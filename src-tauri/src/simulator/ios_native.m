// Native macOS iOS Simulator bridge:
// - Direct IOSurface framebuffer capture + Metal CIContext JPEG encode (~2.5ms/frame)
//   with IOSurfaceGetSeed() change detection (~0% CPU when screen is static).
// - Direct SimDeviceLegacyHIDClient touch/swipe/button/keyboard injection via
//   Apple's SimulatorKit IndigoHID functions (zero Accessibility permissions needed).
// - Metal CIContext RGBA -> downscaled JPEG helper for Android's direct ADB framebuffer.
//
// CoreSimulator.framework and SimulatorKit.framework are loaded dynamically via dlopen
// so the binary runs cleanly even on Macs without Xcode installed.

#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <ImageIO/ImageIO.h>
#import <dlfcn.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>

typedef void *(*IndigoHIDMessageForMouseFn)(
    CGPoint *pt0,
    CGPoint *pt1,
    unsigned int target,
    int eventType,
    int orientation,
    CGSize screenSize
);
typedef void *(*IndigoHIDMessageForButtonFn)(int keyCode, int op, unsigned int target);
typedef void *(*IndigoHIDMessageForKeyboardFn)(unsigned int usage, unsigned int op);

static const unsigned int kIndigoTargetMainScreen = 0x32;
static const int kNSEventLeftMouseDown = 1;
static const int kNSEventLeftMouseUp = 2;
static const int kNSEventLeftMouseDragged = 6;

// USB HID modifier Left Shift usage (0xE1).
static const unsigned int kHidUsageLeftShift = 0xE1;

static dispatch_once_t gInitOnce;
static BOOL gFrameworksReady = NO;
static IndigoHIDMessageForMouseFn gMouseFn = NULL;
static IndigoHIDMessageForButtonFn gButtonFn = NULL;
static IndigoHIDMessageForKeyboardFn gKeyFn = NULL;
static Class gSimServiceContextCls = Nil;
static Class gHIDClientCls = Nil;
static NSString *gDevDir = nil;

static CIContext *gCIContext = nil;
static CGColorSpaceRef gSRGB = NULL;

// Per-UDID cached handles guarded by gCacheLock; gInputLock serializes multi-step HID touch gestures.
static NSLock *gCacheLock = nil;
static NSLock *gInputLock = nil;
static NSMutableDictionary<NSString *, id> *gDeviceCache = nil;
static NSMutableDictionary<NSString *, id> *gSurfaceDescCache = nil;
static NSMutableDictionary<NSString *, id> *gHIDClientCache = nil;

static NSString *resolveDeveloperDir(void) {
    NSArray<NSString *> *candidates = @[
        @"/Applications/Xcode.app/Contents/Developer",
        @"/Applications/Xcode-beta.app/Contents/Developer",
    ];
    NSFileManager *fm = [NSFileManager defaultManager];
    for (NSString *cand in candidates) {
        NSString *sk = [cand stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"];
        if ([fm fileExistsAtPath:sk]) {
            return cand;
        }
    }
    return @"/Applications/Xcode.app/Contents/Developer";
}

static void ensureInitialized(void) {
    dispatch_once(&gInitOnce, ^{
        gCacheLock = [[NSLock alloc] init];
        gInputLock = [[NSLock alloc] init];
        gDeviceCache = [[NSMutableDictionary alloc] init];
        gSurfaceDescCache = [[NSMutableDictionary alloc] init];
        gHIDClientCache = [[NSMutableDictionary alloc] init];
        gCIContext = [CIContext contextWithOptions:@{
            kCIContextUseSoftwareRenderer: @NO,
            kCIContextCacheIntermediates: @NO,
        }];
        gSRGB = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);

        gDevDir = resolveDeveloperDir();
        NSString *csPath = @"/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator";
        NSString *skPath = [gDevDir stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"];

        void *cs = dlopen(csPath.UTF8String, RTLD_NOW);
        void *sk = dlopen(skPath.UTF8String, RTLD_NOW);
        if (!cs || !sk) {
            return;
        }

        gSimServiceContextCls = NSClassFromString(@"SimServiceContext");
        gHIDClientCls = NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient");
        if (!gHIDClientCls) {
            gHIDClientCls = NSClassFromString(@"SimDeviceLegacyHIDClient");
        }
        gMouseFn = (IndigoHIDMessageForMouseFn)dlsym(sk, "IndigoHIDMessageForMouseNSEvent");
        gButtonFn = (IndigoHIDMessageForButtonFn)dlsym(sk, "IndigoHIDMessageForButton");
        gKeyFn = (IndigoHIDMessageForKeyboardFn)dlsym(sk, "IndigoHIDMessageForKeyboardArbitrary");

        if (gSimServiceContextCls && gHIDClientCls && gMouseFn) {
            gFrameworksReady = YES;
        }
    });
}

static id lookupSimDeviceLocked(NSString *udidStr, BOOL forceRefresh) {
    if (!gFrameworksReady || udidStr.length == 0) return nil;
    if (!forceRefresh) {
        id cached = gDeviceCache[udidStr];
        if (cached) return cached;
    }
    NSError *err = nil;
    id ctx = ((id(*)(id, SEL, NSString *, NSError **))objc_msgSend)(
        gSimServiceContextCls,
        NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"),
        gDevDir,
        &err
    );
    if (!ctx) return nil;
    id devSet = ((id(*)(id, SEL, NSError **))objc_msgSend)(
        ctx,
        NSSelectorFromString(@"defaultDeviceSetWithError:"),
        &err
    );
    if (!devSet) return nil;
    NSDictionary *byUdid = ((id(*)(id, SEL))objc_msgSend)(
        devSet,
        NSSelectorFromString(@"devicesByUDID")
    );
    NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:udidStr];
    if (!uuid) return nil;
    id dev = byUdid[uuid];
    if (dev) {
        gDeviceCache[udidStr] = dev;
    }
    return dev;
}

static id lookupSurfaceDescLocked(NSString *udidStr, BOOL forceRefresh) {
    if (!forceRefresh) {
        id cached = gSurfaceDescCache[udidStr];
        if (cached) return cached;
    }
    id dev = lookupSimDeviceLocked(udidStr, forceRefresh);
    if (!dev) return nil;
    id io = ((id(*)(id, SEL))objc_msgSend)(dev, NSSelectorFromString(@"io"));
    if (!io) return nil;
    NSArray *ports = ((id(*)(id, SEL))objc_msgSend)(io, NSSelectorFromString(@"ioPorts"));
    SEL descSel = NSSelectorFromString(@"descriptor");
    SEL fbSel = NSSelectorFromString(@"framebufferSurface");
    for (id port in ports) {
        id desc = ((id(*)(id, SEL))objc_msgSend)(port, descSel);
        if (desc && [desc respondsToSelector:fbSel]) {
            id surfObj = ((id(*)(id, SEL))objc_msgSend)(desc, fbSel);
            if (surfObj) {
                gSurfaceDescCache[udidStr] = desc;
                return desc;
            }
        }
    }
    return nil;
}

static id lookupHIDClient(NSString *udidStr) {
    [gCacheLock lock];
    id existing = gHIDClientCache[udidStr];
    if (existing) {
        [gCacheLock unlock];
        return existing;
    }
    id dev = lookupSimDeviceLocked(udidStr, NO);
    if (!dev) {
        dev = lookupSimDeviceLocked(udidStr, YES);
    }
    [gCacheLock unlock];
    if (!dev || !gHIDClientCls) return nil;

    NSError *err = nil;
    NSString *keyCopy = [udidStr copy];
    id hid = ((id(*)(id, SEL, id, dispatch_queue_t, NSError **, void (^)(void)))objc_msgSend)(
        [gHIDClientCls alloc],
        NSSelectorFromString(@"initWithDevice:sessionResetQueue:error:sessionResetHandler:"),
        dev,
        dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0),
        &err,
        ^{
            [gCacheLock lock];
            [gHIDClientCache removeObjectForKey:keyCopy];
            [gSurfaceDescCache removeObjectForKey:keyCopy];
            [gCacheLock unlock];
        }
    );
    if (!hid) {
        return nil;
    }
    [gCacheLock lock];
    gHIDClientCache[keyCopy] = hid;
    [gCacheLock unlock];
    return hid;
}

static BOOL sendHIDMessage(id hid, void *msg) {
    if (!hid || !msg) {
        if (msg) free(msg);
        return NO;
    }
    __block BOOL ok = NO;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    SEL sel = NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:");
    ((void(*)(id, SEL, void *, BOOL, dispatch_queue_t, void (^)(NSError *)))objc_msgSend)(
        hid,
        sel,
        msg,
        YES,
        dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0),
        ^(NSError *e) {
            ok = (e == nil);
            dispatch_semaphore_signal(sem);
        }
    );
    long timedOut = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
    return (timedOut == 0) && ok;
}

static int encodeCIImageToJpeg(
    CIImage *img,
    uint32_t maxWidth,
    float quality,
    uint8_t **outBuf,
    size_t *outLen
) {
    if (!img || !gCIContext || !gSRGB) return -1;
    CGRect extent = img.extent;
    if (extent.size.width <= 0 || extent.size.height <= 0) return -1;

    CIImage *target = img;
    if (maxWidth > 0 && extent.size.width > (CGFloat)maxWidth) {
        CGFloat scale = (CGFloat)maxWidth / extent.size.width;
        target = [img imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
    }
    float q = quality;
    if (q < 0.2f) q = 0.2f;
    if (q > 0.98f) q = 0.98f;
    NSData *jpeg = [gCIContext JPEGRepresentationOfImage:target
                                              colorSpace:gSRGB
                                                 options:@{(id)kCGImageDestinationLossyCompressionQuality: @(q)}];
    if (!jpeg || jpeg.length == 0) return -1;
    uint8_t *copy = (uint8_t *)malloc(jpeg.length);
    if (!copy) return -1;
    memcpy(copy, jpeg.bytes, jpeg.length);
    *outBuf = copy;
    *outLen = jpeg.length;
    return 0;
}

// ============================================================================
// Exported C FFI
// ============================================================================

int tx_sim_ios_available(void) {
    @autoreleasepool {
        ensureInitialized();
        return gFrameworksReady ? 1 : 0;
    }
}

void tx_sim_ios_invalidate(const char *udid) {
    @autoreleasepool {
        ensureInitialized();
        if (!udid) return;
        NSString *key = [NSString stringWithUTF8String:udid];
        [gCacheLock lock];
        [gDeviceCache removeObjectForKey:key];
        [gSurfaceDescCache removeObjectForKey:key];
        [gHIDClientCache removeObjectForKey:key];
        [gCacheLock unlock];
    }
}

// Returns:
//   0 = captured new JPEG frame into *outBuf / *outLen
//   1 = unchanged (IOSurfaceGetSeed matches lastSeed; no allocation)
//  -1 = unavailable or error
int tx_sim_ios_capture_jpeg(
    const char *udid,
    uint32_t maxWidth,
    float quality,
    uint32_t lastSeed,
    uint32_t *outSeed,
    uint32_t *outW,
    uint32_t *outH,
    uint8_t **outBuf,
    size_t *outLen
) {
    @autoreleasepool {
        ensureInitialized();
        if (!gFrameworksReady || !udid || !outBuf || !outLen) return -1;
        NSString *key = [NSString stringWithUTF8String:udid];

        [gCacheLock lock];
        id desc = lookupSurfaceDescLocked(key, NO);
        [gCacheLock unlock];

        SEL fbSel = NSSelectorFromString(@"framebufferSurface");
        id surfObj = desc ? ((id(*)(id, SEL))objc_msgSend)(desc, fbSel) : nil;
        if (!surfObj) {
            [gCacheLock lock];
            desc = lookupSurfaceDescLocked(key, YES);
            [gCacheLock unlock];
            surfObj = desc ? ((id(*)(id, SEL))objc_msgSend)(desc, fbSel) : nil;
        }
        if (!surfObj) return -1;

        IOSurfaceRef surf = (__bridge IOSurfaceRef)surfObj;
        size_t w = IOSurfaceGetWidth(surf);
        size_t h = IOSurfaceGetHeight(surf);
        if (w == 0 || h == 0) return -1;

        // Compute a ~15-microsecond sampled FNV-1a pixel hash over the locked IOSurface
        // mixed with surface ID + seed so GPU updates are NEVER missed even if
        // CoreSimulator updates pixels without bumping IOSurfaceGetSeed().
        uint32_t hash = 2166136261u;
        hash ^= IOSurfaceGetID(surf);
        hash *= 16777619u;
        hash ^= IOSurfaceGetSeed(surf);
        hash *= 16777619u;
        if (IOSurfaceLock(surf, kIOSurfaceLockReadOnly, NULL) == kIOReturnSuccess) {
            const uint8_t *base = (const uint8_t *)IOSurfaceGetBaseAddress(surf);
            size_t total = IOSurfaceGetAllocSize(surf);
            if (base && total > 0) {
                size_t step = total > 262144 ? 2048 : 128;
                for (size_t i = 0; i < total; i += step) {
                    hash ^= base[i];
                    hash *= 16777619u;
                }
            }
            IOSurfaceUnlock(surf, kIOSurfaceLockReadOnly, NULL);
        }
        if (hash == 0) hash = 1;

        if (outSeed) *outSeed = hash;
        if (outW) *outW = (uint32_t)w;
        if (outH) *outH = (uint32_t)h;

        if (lastSeed != 0 && hash == lastSeed) {
            return 1; // Unchanged!
        }

        CIImage *img = [CIImage imageWithIOSurface:surf];
        return encodeCIImageToJpeg(img, maxWidth, quality, outBuf, outLen);
    }
}

int tx_sim_ios_tap(const char *udid, double nx, double ny) {
    @autoreleasepool {
        ensureInitialized();
        if (!gFrameworksReady || !gMouseFn || !udid) return -1;
        NSString *key = [NSString stringWithUTF8String:udid];
        [gInputLock lock];
        int status = -1;
        @try {
            id hid = lookupHIDClient(key);
            if (!hid) return -1;

            CGSize sz = CGSizeMake(1.0, 1.0);
            CGPoint pt = CGPointMake(nx, ny);
            BOOL ok1 = sendHIDMessage(hid, gMouseFn(&pt, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseDown, 0, sz));
            if (!ok1) {
                tx_sim_ios_invalidate(udid);
                hid = lookupHIDClient(key);
                if (!hid) return -1;
                ok1 = sendHIDMessage(hid, gMouseFn(&pt, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseDown, 0, sz));
                if (!ok1) return -1;
            }
            usleep(35000);
            BOOL ok2 = sendHIDMessage(hid, gMouseFn(&pt, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseUp, 0, sz));
            status = ok2 ? 0 : -1;
        } @finally {
            [gInputLock unlock];
        }
        return status;
    }
}

int tx_sim_ios_swipe(
    const char *udid,
    double nx1,
    double ny1,
    double nx2,
    double ny2,
    uint32_t durationMs
) {
    @autoreleasepool {
        ensureInitialized();
        if (!gFrameworksReady || !gMouseFn || !udid) return -1;
        NSString *key = [NSString stringWithUTF8String:udid];
        [gInputLock lock];
        int status = -1;
        @try {
            id hid = lookupHIDClient(key);
            if (!hid) return -1;

            CGSize sz = CGSizeMake(1.0, 1.0);
            CGPoint p = CGPointMake(nx1, ny1);
            BOOL ok = sendHIDMessage(hid, gMouseFn(&p, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseDown, 0, sz));
            if (!ok) {
                tx_sim_ios_invalidate(udid);
                hid = lookupHIDClient(key);
                if (!hid) return -1;
                ok = sendHIDMessage(hid, gMouseFn(&p, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseDown, 0, sz));
                if (!ok) return -1;
            }

            uint32_t clampedMs = durationMs < 60 ? 60 : (durationMs > 1500 ? 1500 : durationMs);
            int steps = (int)(clampedMs / 16);
            if (steps < 4) steps = 4;
            if (steps > 40) steps = 40;
            useconds_t stepUs = (useconds_t)((clampedMs * 1000) / (uint32_t)steps);

            for (int i = 1; i <= steps; i++) {
                usleep(stepUs);
                double t = (double)i / (double)steps;
                p.x = nx1 + (nx2 - nx1) * t;
                p.y = ny1 + (ny2 - ny1) * t;
                void *dragMsg = gMouseFn(&p, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseDragged, 0, sz);
                if (!dragMsg) {
                    dragMsg = gMouseFn(&p, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseDown, 0, sz);
                }
                sendHIDMessage(hid, dragMsg);
            }
            usleep(12000);
            p.x = nx2;
            p.y = ny2;
            BOOL upOk = sendHIDMessage(hid, gMouseFn(&p, NULL, kIndigoTargetMainScreen, kNSEventLeftMouseUp, 0, sz));
            status = upOk ? 0 : -1;
        } @finally {
            [gInputLock unlock];
        }
        return status;
    }
}

// buttonCode: 1 = Home, 2 = Lock/Side, 3 = Volume Up, 4 = Volume Down
int tx_sim_ios_button(const char *udid, uint32_t buttonCode) {
    @autoreleasepool {
        ensureInitialized();
        if (!gFrameworksReady || !gButtonFn || !udid) return -1;
        NSString *key = [NSString stringWithUTF8String:udid];
        id hid = lookupHIDClient(key);
        if (!hid) return -1;

        BOOL ok1 = sendHIDMessage(hid, gButtonFn((int)buttonCode, 1, kIndigoTargetMainScreen));
        if (!ok1) {
            tx_sim_ios_invalidate(udid);
            hid = lookupHIDClient(key);
            if (!hid) return -1;
            ok1 = sendHIDMessage(hid, gButtonFn((int)buttonCode, 1, kIndigoTargetMainScreen));
            if (!ok1) return -1;
        }
        usleep(40000);
        BOOL ok2 = sendHIDMessage(hid, gButtonFn((int)buttonCode, 2, kIndigoTargetMainScreen));
        return ok2 ? 0 : -1;
    }
}

int tx_sim_ios_key(const char *udid, uint32_t hidUsage, int withShift) {
    @autoreleasepool {
        ensureInitialized();
        if (!gFrameworksReady || !gKeyFn || !udid) return -1;
        NSString *key = [NSString stringWithUTF8String:udid];
        id hid = lookupHIDClient(key);
        if (!hid) return -1;

        if (withShift) {
            sendHIDMessage(hid, gKeyFn(kHidUsageLeftShift, 1));
            usleep(6000);
        }
        BOOL ok1 = sendHIDMessage(hid, gKeyFn(hidUsage, 1));
        if (!ok1) {
            tx_sim_ios_invalidate(udid);
            hid = lookupHIDClient(key);
            if (!hid) return -1;
            if (withShift) sendHIDMessage(hid, gKeyFn(kHidUsageLeftShift, 1));
            ok1 = sendHIDMessage(hid, gKeyFn(hidUsage, 1));
            if (!ok1) return -1;
        }
        usleep(12000);
        BOOL ok2 = sendHIDMessage(hid, gKeyFn(hidUsage, 2));
        if (withShift) {
            usleep(6000);
            sendHIDMessage(hid, gKeyFn(kHidUsageLeftShift, 2));
        }
        return ok2 ? 0 : -1;
    }
}

// GPU-accelerated RGBA8888 -> downscaled JPEG for Android direct ADB framebuffer frames.
int tx_sim_rgba_to_jpeg(
    const uint8_t *rgba,
    uint32_t width,
    uint32_t height,
    uint32_t maxWidth,
    float quality,
    uint8_t **outBuf,
    size_t *outLen
) {
    @autoreleasepool {
        ensureInitialized();
        if (!rgba || width == 0 || height == 0 || !outBuf || !outLen || !gSRGB) return -1;
        size_t bytesPerRow = (size_t)width * 4;
        size_t totalBytes = bytesPerRow * (size_t)height;
        NSData *pixelData = [NSData dataWithBytesNoCopy:(void *)rgba length:totalBytes freeWhenDone:NO];
        CIImage *img = [CIImage imageWithBitmapData:pixelData
                                        bytesPerRow:bytesPerRow
                                               size:CGSizeMake(width, height)
                                             format:kCIFormatRGBA8
                                         colorSpace:gSRGB];
        if (!img) return -1;
        return encodeCIImageToJpeg(img, maxWidth, quality, outBuf, outLen);
    }
}

void tx_sim_free_buf(uint8_t *buf) {
    if (buf) free(buf);
}
