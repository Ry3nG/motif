import AVFoundation

/// Always give the encoder decoded, in-range frames and PCM. Container edit lists
/// alone can leave a preceding keyframe and its dependent pictures in the MP4.
enum ClipWriter {
    private struct Stream {
        let output: AVAssetReaderTrackOutput
        let input: AVAssetWriterInput
    }

    static func write(
        _ source: Source, _ hit: Hit, to url: URL, token: Cancellation,
        progress: (Double) -> Void
    ) throws {
        try token.check()
        let asset = Source.asset(source.url)
        let problem = Issue(motifText("无法将「\(source.name)」导出为 MP4。", "Cannot export “\(source.name)” as MP4."))
        guard source.isCurrent, let video = asset.tracks(withMediaType: .video).first else { throw problem }
        let reader = try AVAssetReader(asset: asset)
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let interval = source.interval(hit.start, hit.end, track: video)
        guard !interval.isEmpty else { throw problem }
        // A reader can retimestamp a partially visible frame to the beginning
        // of its range. Decode a short lead-in and filter by original timestamps.
        let margin = CMTime(value: 1, timescale: 4)
        reader.timeRange = CMTimeRange(
            start: max(.zero, interval.start - margin),
            end: min(asset.duration, interval.end + margin))
        // Put the index ahead of the payload so viewers can seek during transfer.
        writer.shouldOptimizeForNetworkUse = true
        writer.movieTimeScale = 60000
        var streams = [Stream]()
        func connect(_ track: AVAssetTrack, _ decode: [String: Any], _ encode: [String: Any]) throws {
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: decode)
            output.alwaysCopiesSampleData = false
            guard reader.canAdd(output), writer.canApply(outputSettings: encode, forMediaType: track.mediaType)
            else { throw problem }
            let input = AVAssetWriterInput(mediaType: track.mediaType, outputSettings: encode)
            if track.mediaType == .video {
                input.transform = track.preferredTransform
                input.mediaTimeScale = max(60000, track.naturalTimeScale)
            }
            guard writer.canAdd(input) else { throw problem }
            reader.add(output)
            writer.add(input)
            streams.append(Stream(output: output, input: input))
        }

        let size = video.naturalSize
        guard size.width > 0, size.height > 0 else { throw problem }
        try connect(
            video,
            [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange],
            [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: Int(ceil(size.width / 2)) * 2,
                AVVideoHeightKey: Int(ceil(size.height / 2)) * 2,
                AVVideoCompressionPropertiesKey: [AVVideoAllowFrameReorderingKey: false],
            ])
        for track in asset.tracks(withMediaType: .audio)
        where !CMTimeRangeGetIntersection(track.timeRange, otherRange: interval).isEmpty {
            guard let desc = track.formatDescriptions.first,
                let format = CMAudioFormatDescriptionGetStreamBasicDescription(
                    desc as! CMAudioFormatDescription)?.pointee
            else { throw problem }
            let channels = format.mChannelsPerFrame == 1 ? 1 : 2
            let rate = [32000.0, 44100.0, 48000.0].contains(format.mSampleRate) ? format.mSampleRate : 48000.0
            try connect(
                track,
                [
                    AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 16,
                    AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
                    AVLinearPCMIsNonInterleaved: false,
                ],
                [
                    AVFormatIDKey: kAudioFormatMPEG4AAC, AVNumberOfChannelsKey: channels,
                    AVSampleRateKey: rate, AVEncoderBitRateKey: 96000 * channels,
                ])
        }
        defer {
            if reader.status == .reading { reader.cancelReading() }
            if writer.status == .writing { writer.cancelWriting() }
        }
        guard reader.startReading(), writer.startWriting() else {
            throw reader.error ?? writer.error ?? problem
        }
        writer.startSession(atSourceTime: interval.start)

        var wroteVideo = false
        var lastProgress = 0.0
        while !streams.isEmpty {
            try token.check()
            guard writer.status == .writing, reader.status != .failed else {
                throw writer.error ?? reader.error ?? problem
            }
            var advanced = false
            // Alternate ready inputs so neither the sound nor the video queue can starve the other.
            for i in streams.indices.reversed() where streams[i].input.isReadyForMoreMediaData {
                advanced = true
                let stream = streams[i]
                try autoreleasepool {
                    guard let sample = stream.output.copyNextSampleBuffer() else {
                        stream.input.markAsFinished()
                        streams.remove(at: i)
                        return
                    }
                    let timestamp = sample.presentationTimeStamp
                    guard timestamp.isNumeric else { throw problem }
                    if stream.input.mediaType == .audio {
                        guard let slice = try audioSlice(sample, in: interval) else { return }
                        guard stream.input.append(slice) else { throw writer.error ?? problem }
                    } else if timestamp >= interval.start && timestamp < interval.end {
                        var frame = sample
                        if !wroteVideo && timestamp > interval.start {
                            // Hold the first selected frame during a fractional-frame lead-in.
                            var timing = CMSampleTimingInfo(
                                duration: sample.duration + (timestamp - interval.start),
                                presentationTimeStamp: interval.start, decodeTimeStamp: .invalid)
                            var copy: CMSampleBuffer?
                            guard
                                CMSampleBufferCreateCopyWithNewTiming(
                                    allocator: kCFAllocatorDefault, sampleBuffer: sample,
                                    sampleTimingEntryCount: 1, sampleTimingArray: &timing,
                                    sampleBufferOut: &copy) == noErr,
                                let copy
                            else { throw problem }
                            frame = copy
                        }
                        guard stream.input.append(frame) else { throw writer.error ?? problem }
                        wroteVideo = true
                        let fraction = (timestamp - interval.start).seconds / interval.duration.seconds
                        if fraction > lastProgress + 0.01 {
                            lastProgress = fraction
                            progress(fraction)
                        }
                    }
                }
            }
            if !advanced { Thread.sleep(forTimeInterval: 0.002) }
        }
        guard reader.status == .completed else { throw reader.error ?? problem }
        guard wroteVideo else {
            throw Issue(
                motifText("选区内没有完整的画面，请延长片段。", "No video frame starts in the selection. Extend the clip."))
        }
        writer.endSession(atSourceTime: interval.end)
        let finished = DispatchSemaphore(value: 0)
        writer.finishWriting { finished.signal() }
        while finished.wait(timeout: .now() + .milliseconds(50)) == .timedOut { try token.check() }
        try token.check()
        guard writer.status == .completed, source.isCurrent else { throw writer.error ?? problem }
    }

    private static func audioSlice(_ buffer: CMSampleBuffer, in range: CMTimeRange) throws -> CMSampleBuffer? {
        let problem = Issue(motifText("无法裁剪音轨。", "Could not trim the audio track."))
        guard let desc = buffer.formatDescription,
            let rate = CMAudioFormatDescriptionGetStreamBasicDescription(desc)?.pointee.mSampleRate,
            rate > 0, rate < 1_000_000
        else { throw problem }
        func offset(_ boundary: CMTime, _ rounding: CMTimeRoundingMethod) -> Int {
            let delta = boundary - buffer.presentationTimeStamp
            let frames = delta.convertScale(Int32(rate.rounded()), method: rounding)
            return max(0, min(buffer.numSamples, Int(frames.value)))
        }
        let first = offset(range.start, .roundTowardPositiveInfinity)
        let end = offset(range.end, .roundTowardNegativeInfinity)
        guard end > first else { return nil }
        if first == 0 && end == buffer.numSamples { return buffer }
        var slice: CMSampleBuffer?
        let result = CMSampleBufferCopySampleBufferForRange(
            allocator: kCFAllocatorDefault, sampleBuffer: buffer,
            sampleRange: CFRange(location: first, length: end - first),
            sampleBufferOut: &slice)
        guard result == noErr, let slice else { throw problem }
        return slice
    }
}
