function hasTimeBounds({ start, end }) {
  return Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end >= start;
}

function speakerNumber(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function wordGroups(words, defaultSpeaker = null) {
  const groups = [];
  for (const word of words) {
    const text = word.punctuated_word || word.word;
    if (typeof text !== 'string' || !text.trim() || !hasTimeBounds(word)) continue;

    const speaker = speakerNumber(word.speaker) ?? defaultSpeaker;
    const last = groups.at(-1);
    if (!last || speaker !== last.speaker || word.start - last.end > 0.8 || last.words.length >= 40) {
      groups.push({ start: word.start, end: word.end, speaker, words: [text] });
    } else {
      last.end = Math.max(last.end, word.end);
      last.words.push(text);
    }
  }
  return groups.map(({ words: groupWords, ...group }) => ({
    ...group,
    text: groupWords.join(' ').replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。！？、]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。！？、])/gu, ''),
  }));
}

export function toTranscript(payload) {
  const channel = payload?.results?.channels?.[0];
  const alternative = channel?.alternatives?.[0];
  if (!alternative) return null;

  const utterances = payload.results.utterances ?? [];
  const turns = utterances.flatMap(utterance => {
    const speaker = speakerNumber(utterance.speaker);
    const words = utterance.words ?? [];
    const hasMultipleSpeakers = words.some(word => speakerNumber(word.speaker) !== null && word.speaker !== speaker);
    if (speaker !== null && !hasMultipleSpeakers && hasTimeBounds(utterance) && utterance.transcript?.trim()) {
      return [{ start: utterance.start, end: utterance.end, text: utterance.transcript.trim(), speaker }];
    }
    return wordGroups(words, speaker);
  });
  const groups = (turns.length ? turns : wordGroups(alternative.words ?? [])).sort((a, b) => a.start - b.start);
  if (!groups.length) return alternative.transcript?.trim() ? null : { segments: [] };

  const speakers = new Map();
  const segments = groups.map(({ start, end, text, speaker }, index) => {
    const speakerId = speaker === null ? 'unassigned' : `speaker-${speaker}`;
    if (!speakers.has(speakerId)) {
      speakers.set(speakerId, {
        id: speakerId,
        name: speaker === null ? 'Unknown speaker' : `Speaker ${speaker + 1}`,
        confirmed: false,
      });
    }
    return { id: `asr-segment-${index}`, start, end, text, speakerId };
  });
  const segmentEnd = segments.reduce((latest, segment) => Math.max(latest, segment.end), 0);
  const providerDuration = payload.metadata?.duration;
  const detectedLanguage = channel.detected_language;
  return {
    segments,
    speakers: [...speakers.values()],
    engine: 'deepgram',
    duration: Number.isFinite(providerDuration) ? Math.max(providerDuration, segmentEnd) : segmentEnd,
    ...(typeof detectedLanguage === 'string' && detectedLanguage !== 'multi' ? { language: detectedLanguage } : {}),
    timingSource: 'asr-word-timestamps',
    diarizationStatus: segments.some(segment => segment.speakerId !== 'unassigned') ? 'completed' : 'not-run',
  };
}

