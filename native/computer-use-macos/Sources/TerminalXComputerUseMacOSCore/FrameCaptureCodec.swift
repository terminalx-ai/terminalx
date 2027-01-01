import CoreGraphics
import Foundation
import ImageIO

public enum FrameImageFormat: String, Equatable, Sendable, CaseIterable {
    case jpeg
    case png

    public var utTypeIdentifier: CFString {
        switch self {
        case .jpeg:
            return "public.jpeg" as CFString
        case .png:
            return "public.png" as CFString
        }
    }

    public static func parse(_ raw: String?) -> Result<FrameImageFormat, ActionArgumentValidationError> {
        guard let raw else { return .success(.jpeg) }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "jpeg", "jpg":
            return .success(.jpeg)
        case "png":
            return .success(.png)
        default:
            return .failure(ActionArgumentValidationError("unsupported frame format '\(raw)'; expected 'jpeg' or 'png'"))
        }
    }
}

public struct EncodedFrame: Equatable, Sendable {
    public let data: Data
    public let format: FrameImageFormat
    public let width: Int
    public let height: Int

    public init(data: Data, format: FrameImageFormat, width: Int, height: Int) {
        self.data = data
        self.format = format
        self.width = width
        self.height = height
    }
}

/// Fast visual-only frame hashing and JPEG/PNG encoding for the `captureFrame` RPC.
///
/// Computes a 64-bit FNV-1a content hash directly over active pixel rows (skipping
/// GPU/IOSurface row-alignment padding bytes that may contain uninitialized memory)
/// so unchanged frames return without image compression or base64 encoding.
public enum FrameCaptureCodec {
    public static let defaultFormat: FrameImageFormat = .jpeg
    public static let defaultQuality: Double = 0.80
    public static let minQuality: Double = 0.05
    public static let maxQuality: Double = 1.0
    public static let defaultMaxEdge: Int = 1_280
    public static let minMaxEdge: Int = 64
    public static let maxMaxEdge: Int = 4_096

    private static let fnvOffsetBasis: UInt64 = 0xcbf2_9ce4_8422_2325
    private static let fnvPrime: UInt64 = 0x0000_0100_0000_01b3
    private static let hexAlphabet: [UInt8] = Array("0123456789abcdef".utf8)

    public static func validateQuality(_ raw: Double?) -> Result<Double, ActionArgumentValidationError> {
        guard let raw else { return .success(defaultQuality) }
        guard raw.isFinite, raw >= minQuality, raw <= maxQuality else {
            return .failure(
                ActionArgumentValidationError("quality must be between \(minQuality) and \(maxQuality)")
            )
        }
        return .success(raw)
    }

    public static func validateMaxEdge(_ raw: Double?) -> Result<Int, ActionArgumentValidationError> {
        guard let raw else { return .success(defaultMaxEdge) }
        guard raw.isFinite,
              raw.rounded(.towardZero) == raw,
              let parsed = boundedInteger(raw, as: Int.self),
              parsed >= minMaxEdge,
              parsed <= maxMaxEdge
        else {
            return .failure(
                ActionArgumentValidationError("maxEdge must be an integer between \(minMaxEdge) and \(maxMaxEdge)")
            )
        }
        return .success(parsed)
    }

    public static func matchesIfNoneMatch(_ ifNoneMatch: String?, frameHash: String) -> Bool {
        guard let candidate = ifNoneMatch?.trimmingCharacters(in: .whitespacesAndNewlines),
              !candidate.isEmpty
        else {
            return false
        }
        return candidate.caseInsensitiveCompare(frameHash) == .orderedSame
    }

    /// Computes a 64-bit word-accelerated FNV-1a hash over the active pixel bytes
    /// of each scanline, ignoring trailing row-alignment padding bytes.
    public static func fnv1a64(
        pixels: UnsafeRawBufferPointer,
        width: Int,
        height: Int,
        bytesPerRow: Int,
        bytesPerPixel: Int
    ) -> UInt64 {
        var hash = fnvOffsetBasis
        hash ^= UInt64(bitPattern: Int64(width))
        hash &*= fnvPrime
        hash ^= UInt64(bitPattern: Int64(height))
        hash &*= fnvPrime
        hash ^= UInt64(bitPattern: Int64(bytesPerPixel))
        hash &*= fnvPrime

        guard width > 0, height > 0, bytesPerRow > 0, bytesPerPixel > 0, let base = pixels.baseAddress else {
            return hash
        }
        let activeRowBytes = min(bytesPerRow, width * bytesPerPixel)
        let totalCount = pixels.count

        for row in 0..<height {
            let rowStart = row * bytesPerRow
            guard rowStart < totalCount else { break }
            let rowEnd = min(rowStart + activeRowBytes, totalCount)
            let rowLen = rowEnd - rowStart
            let wordCount = rowLen >> 3
            var offset = rowStart
            for _ in 0..<wordCount {
                let word = base.loadUnaligned(fromByteOffset: offset, as: UInt64.self)
                hash ^= word
                hash &*= fnvPrime
                offset += 8
            }
            while offset < rowEnd {
                hash ^= UInt64(pixels[offset])
                hash &*= fnvPrime
                offset += 1
            }
        }
        return hash
    }

    public static func formatHash(_ value: UInt64) -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        var remaining = value
        for index in stride(from: 15, through: 0, by: -1) {
            bytes[index] = hexAlphabet[Int(remaining & 0x0f)]
            remaining >>= 4
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    public static func frameHash(of image: CGImage) -> String? {
        guard let cfData = image.dataProvider?.data,
              let pointer = CFDataGetBytePtr(cfData)
        else {
            return nil
        }
        let length = CFDataGetLength(cfData)
        let buffer = UnsafeRawBufferPointer(start: pointer, count: length)
        let bytesPerPixel = max(1, (image.bitsPerPixel + 7) / 8)
        let digest = fnv1a64(
            pixels: buffer,
            width: image.width,
            height: image.height,
            bytesPerRow: image.bytesPerRow,
            bytesPerPixel: bytesPerPixel
        )
        return formatHash(digest)
    }

    /// Downscales `image` on CPU only if its longest edge exceeds `maxEdge`.
    /// When ScreenCaptureKit already GPU-scaled the capture, this is a zero-copy no-op.
    public static func resizeIfNeeded(_ image: CGImage, maxEdge: Int) -> CGImage {
        let longest = max(image.width, image.height)
        guard longest > maxEdge, maxEdge > 0 else {
            return image
        }
        let scale = ScreenshotScalePolicy.initialScale(
            width: image.width,
            height: image.height,
            maxEdge: Double(maxEdge)
        )
        let dims = ScreenshotScalePolicy.scaledDimensions(
            originalWidth: image.width,
            originalHeight: image.height,
            scale: scale
        )
        return resizeImage(image, width: dims.width, height: dims.height, opaque: false) ?? image
    }

    public static func encode(
        _ image: CGImage,
        format: FrameImageFormat,
        quality: Double = defaultQuality,
        maxEdge: Int = defaultMaxEdge
    ) -> EncodedFrame? {
        let bounded = resizeIfNeeded(image, maxEdge: maxEdge)
        switch format {
        case .jpeg:
            return encodeJpeg(bounded, quality: quality)
        case .png:
            return encodeBoundedPng(bounded, maxEdge: maxEdge)
        }
    }

    private static func encodeJpeg(_ image: CGImage, quality: Double) -> EncodedFrame? {
        // JPEG does not support alpha; strip alpha by reinterpreting opaque 32-bit
        // BGRA/RGBA buffers or drawing into an RGBX context when alpha is present so
        // ImageIO never logs alpha-channel warnings or does unexpected premultiply work.
        let imageToEncode: CGImage
        if hasNonIgnoredAlpha(image) {
            imageToEncode = makeOpaqueCopy(image) ?? image
        } else {
            imageToEncode = image
        }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            data as CFMutableData,
            FrameImageFormat.jpeg.utTypeIdentifier,
            1,
            nil
        ) else {
            return nil
        }
        let clampedQuality = min(max(quality, minQuality), maxQuality)
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: clampedQuality,
        ]
        CGImageDestinationAddImage(destination, imageToEncode, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            return nil
        }
        return EncodedFrame(
            data: data as Data,
            format: .jpeg,
            width: imageToEncode.width,
            height: imageToEncode.height
        )
    }

    private static func encodePngBytes(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            data as CFMutableData,
            FrameImageFormat.png.utTypeIdentifier,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            return nil
        }
        return data as Data
    }

    private static func encodeBoundedPng(_ image: CGImage, maxEdge: Int) -> EncodedFrame? {
        guard let firstData = encodePngBytes(image) else { return nil }
        var best = EncodedFrame(data: firstData, format: .png, width: image.width, height: image.height)
        if best.data.count <= ScreenshotScalePolicy.maxPngBytes {
            return best
        }
        let initialScale = ScreenshotScalePolicy.initialScale(
            width: image.width,
            height: image.height,
            maxEdge: Double(maxEdge)
        )
        let floorScale = ScreenshotScalePolicy.floorScale(
            initialScale: initialScale,
            width: image.width,
            height: image.height
        )
        var scale = initialScale
        var prevWidth = best.width
        var prevHeight = best.height
        for _ in 1..<ScreenshotScalePolicy.maxEncodeAttempts {
            guard let nextScale = ScreenshotScalePolicy.nextScale(
                currentScale: scale,
                currentBytes: best.data.count,
                maxBytes: ScreenshotScalePolicy.maxPngBytes,
                floorScale: floorScale
            ) else {
                break
            }
            scale = nextScale
            let dims = ScreenshotScalePolicy.scaledDimensions(
                originalWidth: image.width,
                originalHeight: image.height,
                scale: scale
            )
            if dims.width == prevWidth && dims.height == prevHeight {
                break
            }
            prevWidth = dims.width
            prevHeight = dims.height
            let resized: EncodedFrame? = autoreleasepool {
                guard let scaledImage = resizeImage(image, width: dims.width, height: dims.height, opaque: false),
                      let data = encodePngBytes(scaledImage)
                else {
                    return nil
                }
                return EncodedFrame(data: data, format: .png, width: dims.width, height: dims.height)
            }
            guard let resized else { break }
            best = resized
            if resized.data.count <= ScreenshotScalePolicy.maxPngBytes {
                return resized
            }
        }
        return best
    }

    private static func hasNonIgnoredAlpha(_ image: CGImage) -> Bool {
        switch image.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast:
            return false
        default:
            return true
        }
    }

    private static func makeOpaqueCopy(_ image: CGImage) -> CGImage? {
        // Fast path: when pixel data is standard 32-bit premultiplied BGRA/RGBA
        // from ScreenCaptureKit or CGWindowList, reinterpreting alphaInfo to
        // noneSkipFirst/noneSkipLast avoids allocating or copying the pixel buffer.
        if image.bitsPerComponent == 8 && image.bitsPerPixel == 32,
           let provider = image.dataProvider,
           let colorSpace = image.colorSpace {
            let newAlpha: CGImageAlphaInfo?
            switch image.alphaInfo {
            case .premultipliedFirst, .first:
                newAlpha = .noneSkipFirst
            case .premultipliedLast, .last:
                newAlpha = .noneSkipLast
            default:
                newAlpha = nil
            }
            if let newAlpha {
                let byteOrderBits = image.bitmapInfo.rawValue & CGBitmapInfo.byteOrderMask.rawValue
                let newBitmapInfo = CGBitmapInfo(rawValue: byteOrderBits | newAlpha.rawValue)
                if let reinterpreted = CGImage(
                    width: image.width,
                    height: image.height,
                    bitsPerComponent: image.bitsPerComponent,
                    bitsPerPixel: image.bitsPerPixel,
                    bytesPerRow: image.bytesPerRow,
                    space: colorSpace,
                    bitmapInfo: newBitmapInfo,
                    provider: provider,
                    decode: image.decode,
                    shouldInterpolate: image.shouldInterpolate,
                    intent: image.renderingIntent
                ) {
                    return reinterpreted
                }
            }
        }
        return resizeImage(image, width: image.width, height: image.height, opaque: true)
    }

    private static func resizeImage(
        _ image: CGImage,
        width: Int,
        height: Int,
        opaque: Bool
    ) -> CGImage? {
        let bitmapInfo: UInt32 = opaque
            ? (CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
            : CGImageAlphaInfo.premultipliedLast.rawValue
        guard let context = CGContext(
            data: nil,
            width: max(1, width),
            height: max(1, height),
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()
    }
}
