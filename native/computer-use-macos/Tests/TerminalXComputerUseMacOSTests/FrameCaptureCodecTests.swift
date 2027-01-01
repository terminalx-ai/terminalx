import CoreGraphics
import XCTest
@testable import TerminalXComputerUseMacOSCore

final class FrameCaptureCodecTests: XCTestCase {
    func testFormatParsingSupportsDefaultJpegJpgAndPng() {
        XCTAssertEqual(FrameImageFormat.parse(nil), .success(.jpeg))
        XCTAssertEqual(FrameImageFormat.parse("jpeg"), .success(.jpeg))
        XCTAssertEqual(FrameImageFormat.parse("JPG"), .success(.jpeg))
        XCTAssertEqual(FrameImageFormat.parse(" png "), .success(.png))
        if case .success = FrameImageFormat.parse("webp") {
            XCTFail("expected webp format to fail validation")
        }
    }

    func testQualityAndMaxEdgeValidation() {
        XCTAssertEqual(FrameCaptureCodec.validateQuality(nil), .success(0.80))
        XCTAssertEqual(FrameCaptureCodec.validateQuality(0.05), .success(0.05))
        XCTAssertEqual(FrameCaptureCodec.validateQuality(1.0), .success(1.0))
        XCTAssertNil(try? FrameCaptureCodec.validateQuality(0.0).get())
        XCTAssertNil(try? FrameCaptureCodec.validateQuality(1.1).get())
        XCTAssertNil(try? FrameCaptureCodec.validateQuality(.nan).get())
        XCTAssertNil(try? FrameCaptureCodec.validateQuality(.infinity).get())

        XCTAssertEqual(FrameCaptureCodec.validateMaxEdge(nil), .success(1_280))
        XCTAssertEqual(FrameCaptureCodec.validateMaxEdge(64), .success(64))
        XCTAssertEqual(FrameCaptureCodec.validateMaxEdge(4_096), .success(4_096))
        XCTAssertNil(try? FrameCaptureCodec.validateMaxEdge(32).get())
        XCTAssertNil(try? FrameCaptureCodec.validateMaxEdge(8_192).get())
        XCTAssertNil(try? FrameCaptureCodec.validateMaxEdge(128.5).get())
        XCTAssertNil(try? FrameCaptureCodec.validateMaxEdge(.nan).get())
    }

    func testIfNoneMatchComparisonIsCaseInsensitiveAndTrimmed() {
        XCTAssertTrue(FrameCaptureCodec.matchesIfNoneMatch("0123456789abcdef", frameHash: "0123456789abcdef"))
        XCTAssertTrue(FrameCaptureCodec.matchesIfNoneMatch(" 0123456789ABCDEF \n", frameHash: "0123456789abcdef"))
        XCTAssertFalse(FrameCaptureCodec.matchesIfNoneMatch("fedcba9876543210", frameHash: "0123456789abcdef"))
        XCTAssertFalse(FrameCaptureCodec.matchesIfNoneMatch(nil, frameHash: "0123456789abcdef"))
        XCTAssertFalse(FrameCaptureCodec.matchesIfNoneMatch("   ", frameHash: "0123456789abcdef"))
    }

    func testFnv1a64IgnoresRowPaddingBytesAndDetectsSinglePixelChanges() {
        let width = 13
        let height = 7
        let bytesPerPixel = 4
        let activeRowBytes = width * bytesPerPixel // 52 bytes
        let paddedBytesPerRow = 64 // 12 bytes of row-alignment padding per row

        var bufferA = [UInt8](repeating: 0, count: height * paddedBytesPerRow)
        var bufferB = [UInt8](repeating: 0, count: height * paddedBytesPerRow)
        for row in 0..<height {
            for col in 0..<activeRowBytes {
                let value = UInt8((row * 31 + col * 17) & 0xff)
                bufferA[row * paddedBytesPerRow + col] = value
                bufferB[row * paddedBytesPerRow + col] = value
            }
            // Fill trailing row padding with different garbage bytes in A vs B.
            for pad in activeRowBytes..<paddedBytesPerRow {
                bufferA[row * paddedBytesPerRow + pad] = 0xAA
                bufferB[row * paddedBytesPerRow + pad] = 0x55
            }
        }

        let hashA = bufferA.withUnsafeBytes {
            FrameCaptureCodec.fnv1a64(
                pixels: $0,
                width: width,
                height: height,
                bytesPerRow: paddedBytesPerRow,
                bytesPerPixel: bytesPerPixel
            )
        }
        let hashB = bufferB.withUnsafeBytes {
            FrameCaptureCodec.fnv1a64(
                pixels: $0,
                width: width,
                height: height,
                bytesPerRow: paddedBytesPerRow,
                bytesPerPixel: bytesPerPixel
            )
        }
        XCTAssertEqual(hashA, hashB, "trailing IOSurface/GPU row padding must not affect the frame hash")

        // Flip a single active byte at the very last pixel of the last row.
        bufferB[(height - 1) * paddedBytesPerRow + (activeRowBytes - 1)] ^= 0x01
        let hashMutated = bufferB.withUnsafeBytes {
            FrameCaptureCodec.fnv1a64(
                pixels: $0,
                width: width,
                height: height,
                bytesPerRow: paddedBytesPerRow,
                bytesPerPixel: bytesPerPixel
            )
        }
        XCTAssertNotEqual(hashA, hashMutated, "a 1-bit pixel change must produce a different hash")
        XCTAssertEqual(FrameCaptureCodec.formatHash(hashA).count, 16)
    }

    func testFrameHashAndJpegVsPngEncodingOnSyntheticGradientImage() throws {
        let imageA = try makeGradientImage(width: 1280, height: 800, seed: 1)
        let imageACopy = try makeGradientImage(width: 1280, height: 800, seed: 1)
        let imageB = try makeGradientImage(width: 1280, height: 800, seed: 2)

        let hashA = try XCTUnwrap(FrameCaptureCodec.frameHash(of: imageA))
        let hashACopy = try XCTUnwrap(FrameCaptureCodec.frameHash(of: imageACopy))
        let hashB = try XCTUnwrap(FrameCaptureCodec.frameHash(of: imageB))
        XCTAssertEqual(hashA.count, 16)
        XCTAssertEqual(hashA, hashACopy)
        XCTAssertNotEqual(hashA, hashB)

        let jpeg = try XCTUnwrap(FrameCaptureCodec.encode(imageA, format: .jpeg, quality: 0.80, maxEdge: 1_280))
        XCTAssertEqual(jpeg.format, .jpeg)
        XCTAssertEqual(jpeg.width, 1_280)
        XCTAssertEqual(jpeg.height, 800)
        XCTAssertGreaterThan(jpeg.data.count, 100)
        // JPEG SOI magic bytes: FF D8 FF
        XCTAssertEqual(jpeg.data[0], 0xFF)
        XCTAssertEqual(jpeg.data[1], 0xD8)
        XCTAssertEqual(jpeg.data[2], 0xFF)

        let png = try XCTUnwrap(FrameCaptureCodec.encode(imageA, format: .png, quality: 0.80, maxEdge: 1_280))
        XCTAssertEqual(png.format, .png)
        XCTAssertLessThanOrEqual(png.width, 1_280)
        XCTAssertLessThanOrEqual(png.height, 800)
        XCTAssertLessThanOrEqual(png.data.count, ScreenshotScalePolicy.maxPngBytes)
        // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
        XCTAssertEqual(Array(png.data.prefix(8)), [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        XCTAssertLessThan(jpeg.data.count, png.data.count, "JPEG q=0.80 at full 1280x800 should still be smaller than bounded PNG")
    }

    func testEncodeDownscalesOversizedImageToMaxEdge() throws {
        let oversized = try makeGradientImage(width: 2560, height: 1600, seed: 7)
        let encoded = try XCTUnwrap(FrameCaptureCodec.encode(oversized, format: .jpeg, quality: 0.80, maxEdge: 1_280))
        XCTAssertEqual(encoded.width, 1_280)
        XCTAssertEqual(encoded.height, 800)
        XCTAssertEqual(encoded.data[0], 0xFF)
        XCTAssertEqual(encoded.data[1], 0xD8)
    }

    private func makeGradientImage(width: Int, height: Int, seed: UInt8) throws -> CGImage {
        let bytesPerRow = width * 4
        var pixels = [UInt8](repeating: 255, count: height * bytesPerRow)
        // Smooth photographic gradient with subtle low-amplitude dither (representative
        // of real browser/desktop UI screenshots rather than high-frequency XOR fractals).
        var rng: UInt64 = 0x9e37_79b9_7f4a_7c15 ^ UInt64(seed)
        for y in 0..<height {
            let rowBase = y * bytesPerRow
            let gy = (y * 255) / max(1, height - 1)
            for x in 0..<width {
                rng ^= rng >> 12
                rng ^= rng << 25
                rng ^= rng >> 27
                let jitter = Int(rng & 0x07)
                let gx = (x * 255) / max(1, width - 1)
                let offset = rowBase + x * 4
                pixels[offset] = UInt8(min(255, (gx &+ Int(seed) &* 5 &+ jitter)))
                pixels[offset + 1] = UInt8(min(255, (gy &+ Int(seed) &* 3 &+ (jitter >> 1))))
                pixels[offset + 2] = UInt8(min(255, ((gx + gy) / 2 &+ jitter)))
                pixels[offset + 3] = 255
            }
        }
        let data = Data(pixels)
        let provider = try XCTUnwrap(CGDataProvider(data: data as CFData))
        let bitmapInfo = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue)
        return try XCTUnwrap(
            CGImage(
                width: width,
                height: height,
                bitsPerComponent: 8,
                bitsPerPixel: 32,
                bytesPerRow: bytesPerRow,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: bitmapInfo,
                provider: provider,
                decode: nil,
                shouldInterpolate: true,
                intent: .defaultIntent
            )
        )
    }
}
