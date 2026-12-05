// Pure helpers for opening a session and handling history replies.

export async function loadHistory(readHistory, params) {
  try {
    const history = await readHistory(params);
    return {
      units: history.units || [],
      from: history.from ?? null,
      reset: !!history.reset,
      unsupported: false,
    };
  } catch (err) {
    if (err && err.kind === "unsupported") {
      return {units: [], from: null, reset: false, unsupported: true};
    }
    throw err;
  }
}

export function mergeOpenedSession(prev, reply, history) {
  const sameEpoch = !!(
    prev &&
    prev.cursor &&
    reply.cursor &&
    prev.cursor.epoch === reply.cursor.epoch
  );
  if (history.unsupported) {
    return {
      cursor: reply.cursor,
      units: sameEpoch ? [...prev.units] : [],
      from: null,
      seq: sameEpoch ? Math.max(prev.seq, reply.cursor.seq) : reply.cursor.seq,
      historyUnsupported: true,
    };
  }
  return {
    cursor: reply.cursor,
    units: history.units,
    from: history.from,
    seq: reply.cursor.seq,
    historyUnsupported: false,
  };
}
