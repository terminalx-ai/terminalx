/**
 * TerminalX Desktop Voice Capture AudioWorkletProcessor.
 *
 * Streams raw mono Float32 microphone frames from the audio rendering thread
 * to the main thread via transferable ArrayBuffers without blocking audio I/O.
 */
class TerminalXVoiceCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs && inputs[0];
    if (input && input.length > 0 && input[0] && input[0].length > 0) {
      const channelCount = input.length;
      const frameLength = input[0].length;
      const mono = new Float32Array(frameLength);
      if (channelCount === 1) {
        mono.set(input[0]);
      } else {
        for (let i = 0; i < frameLength; i += 1) {
          let sum = 0;
          for (let ch = 0; ch < channelCount; ch += 1) {
            sum += input[ch][i] || 0;
          }
          mono[i] = sum / channelCount;
        }
      }
      this.port.postMessage(mono, [mono.buffer]);
    }
    return true;
  }
}

registerProcessor("terminalx-voice-capture-processor", TerminalXVoiceCaptureProcessor);
