import sdk from 'microsoft-cognitiveservices-speech-sdk'

export const azureVoices = [
  { id: 'en-US-JennyNeural', language: 'en', label: 'Jenny (US)' },
  { id: 'en-US-GuyNeural', language: 'en', label: 'Guy (US)' },
  { id: 'es-ES-ElviraNeural', language: 'es', label: 'Elvira (Spain)' },
  { id: 'es-ES-AlvaroNeural', language: 'es', label: 'Álvaro (Spain)' },
]
const locales = { en: 'en-US', es: 'es-ES' }
export const maxPcm = 160_000
export const maxSpeechText = 400

export class SpeechProviderError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function withDeadline(launch, close, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      try { close() } catch { /* SDK cleanup is best effort */ }
      callback(value)
    }
    const abort = () => finish(reject, new SpeechProviderError('cancelled'))
    const timer = setTimeout(() => finish(reject, new SpeechProviderError('unavailable')), 8000)
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      launch(value => finish(resolve, value), () => finish(reject, new SpeechProviderError('unavailable')))
    } catch {
      finish(reject, new SpeechProviderError('unavailable'))
    }
  })
}

export function createAzureSpeech({
  key = process.env.AZURE_SPEECH_KEY,
  region = process.env.AZURE_SPEECH_REGION,
} = {}) {
  if (!key || !/^[a-z][a-z0-9]{2,31}$/.test(region || '')) return null
  // Regional SDK routing covers standard Speech resources. Never send the subscription
  // key to a user-supplied URL or return it from a browser endpoint.
  return {
    recognize(pcm, from, to, onPartial, signal) {
      const config = sdk.SpeechTranslationConfig.fromSubscription(key, region)
      config.speechRecognitionLanguage = locales[from] || locales.en
      config.addTargetLanguage(to)
      const audio = sdk.AudioInputStream.createPushStream(sdk.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1))
      const source = sdk.AudioConfig.fromStreamInput(audio)
      const recognizer = from === 'auto'
        ? sdk.TranslationRecognizer.FromConfig(config, sdk.AutoDetectSourceLanguageConfig.fromLanguages(Object.values(locales)), source)
        : new sdk.TranslationRecognizer(config, source)
      let lastPartial = 0
      recognizer.recognizing = (_sender, { result }) => {
        const text = result.text?.trim().slice(0, maxSpeechText)
        if (text && !signal?.aborted && Date.now() - lastPartial >= 250) {
          lastPartial = Date.now()
          onPartial?.(text)
        }
      }
      return withDeadline((done, fail) => {
        recognizer.recognizeOnceAsync(result => {
          if (result.reason === sdk.ResultReason.NoMatch) return done(null)
          if (result.reason !== sdk.ResultReason.TranslatedSpeech) {
            const details = sdk.CancellationDetails.fromResult(result)
            return done({ error: details.ErrorCode === sdk.CancellationErrorCode.TooManyRequests ? 'quota' : 'unavailable' })
          }
          const detected = from === 'auto'
            ? sdk.AutoDetectSourceLanguageResult.fromResult(result).language?.split('-')[0] : from
          done({
            source: locales[detected] ? detected : null,
            text: result.text?.trim().slice(0, maxSpeechText),
            translation: result.translations.get(to)?.trim().slice(0, maxSpeechText),
          })
        }, fail)
        audio.write(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength))
        audio.close()
      }, () => { try { recognizer.close() } finally { audio.close(); source.close?.() } }, signal)
    },
    async synthesize(text, to, voice, onAudio, signal) {
      const config = sdk.SpeechConfig.fromSubscription(key, region)
      config.speechSynthesisVoiceName = azureVoices.find(item => item.id === voice && item.language === to)?.id
        || azureVoices.find(item => item.language === to).id
      config.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Raw24Khz16BitMonoPcm
      const synthesizer = new sdk.SpeechSynthesizer(config, null)
      let streamed = 0
      synthesizer.synthesizing = (_sender, { result }) => {
        if (signal?.aborted || !result.audioData?.byteLength || !onAudio) return
        const available = Math.min(result.audioData.byteLength, 576_000 - streamed) & ~1
        if (available > 0) {
          streamed += available
          onAudio(Buffer.from(result.audioData).subarray(0, available))
        }
      }
      return withDeadline((done, fail) => {
        synthesizer.speakTextAsync(text, result => {
          if (result.reason !== sdk.ResultReason.SynthesizingAudioCompleted) {
            const details = sdk.CancellationDetails.fromResult(result)
            return done({ error: details.ErrorCode === sdk.CancellationErrorCode.TooManyRequests ? 'quota' : 'unavailable' })
          }
          const pcm = Buffer.from(result.audioData)
          if (streamed) return done({})
          done(pcm.length > 0 && pcm.length <= 576_000 ? { pcm } : { error: 'unavailable' })
        }, fail)
      }, () => synthesizer.close(), signal)
    },
  }
}
