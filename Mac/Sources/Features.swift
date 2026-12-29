import Accelerate
import CoreML
import CoreVideo

/// DINOv2-S/14. Returns one unit-length CLS block followed by the 16
/// unit-length tiles in row-major order. Each block contains 384 floats.
final class FeatureEngine {
    static let blockSize = 384
    static let dimension = 17 * blockSize
    private let model: MLModel
    private let input: MLImageConstraint

    init(modelURL: URL) throws {
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .all
        model = try MLModel(contentsOf: modelURL, configuration: configuration)
        guard let constraint = model.modelDescription.inputDescriptionsByName["image"]?.imageConstraint
        else { throw EngineError.unsupportedModel }
        input = constraint
    }

    /// Supply an upright frame. Scale the full field of view to include actions at the edges.
    func extract(_ frame: CGImage) throws -> [Float] {
        try autoreleasepool {
            let image = try imageValue(frame)
            let result = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["image": image]))
            guard let features = result.featureValue(for: "features")?.multiArrayValue,
                features.count == Self.dimension, features.dataType == .float32,
                features.strides == [1]
            else { throw EngineError.unsupportedModel }
            var vector = features.withUnsafeBytes {
                Array($0.bindMemory(to: Float.self).prefix(Self.dimension))
            }
            try vector.withUnsafeMutableBufferPointer { buffer in
                let width = vDSP_Length(Self.blockSize)
                for offset in stride(from: 0, to: buffer.count, by: Self.blockSize) {
                    let block = buffer.baseAddress! + offset
                    var sum: Float = 0
                    vDSP_svesq(block, 1, &sum, width)
                    guard sum.isFinite, sum > 1e-9 else { throw EngineError.invalidEmbedding }
                    var scale = 1 / sum.squareRoot()
                    vDSP_vsmul(block, 1, &scale, block, 1, width)
                }
            }
            return vector
        }
    }

    private func imageValue(_ frame: CGImage) throws -> MLFeatureValue {
        var candidate: CVPixelBuffer?
        let size = (input.pixelsWide, input.pixelsHigh)
        let format = kCVPixelFormatType_32BGRA
        let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:] as NSDictionary] as CFDictionary
        guard CVPixelBufferCreate(nil, size.0, size.1, format, attributes, &candidate) == kCVReturnSuccess,
            let buffer = candidate,
            CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess
        else {
            throw EngineError.invalidEmbedding
        }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let bits = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
        guard
            let context = CGContext(
                data: CVPixelBufferGetBaseAddress(buffer),
                width: size.0, height: size.1, bitsPerComponent: 8,
                bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: bits)
        else {
            throw EngineError.invalidEmbedding
        }
        context.interpolationQuality = .medium
        context.setBlendMode(.copy)
        context.draw(frame, in: CGRect(x: 0, y: 0, width: size.0, height: size.1))
        return MLFeatureValue(pixelBuffer: buffer)
    }

    private enum EngineError: LocalizedError {
        case unsupportedModel, invalidEmbedding
        var errorDescription: String? {
            switch self {
            case .unsupportedModel:
                return motifText("视觉模型格式与当前版本不匹配。", "This version cannot read the visual model.")
            case .invalidEmbedding:
                return motifText("视频帧特征无效，请尝试另一段画面。", "Invalid frame features. Try another segment.")
            }
        }
    }
}
