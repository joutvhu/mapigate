export const GRPC_WEB_EMPTY_REQUEST_FRAME = Buffer.from([0, 0, 0, 0, 0]);

function readVarint(buf: Buffer, offset: number): { value: number; nextOffset: number } | null {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
    shift += 7;
    if (shift > 49) return null;
  }
  return null;
}

function skipWireField(buf: Buffer, offset: number, wireType: number): number | null {
  if (wireType === 0) {
    const v = readVarint(buf, offset);
    return v ? v.nextOffset : null;
  }
  if (wireType === 1) {
    return offset + 8 <= buf.length ? offset + 8 : null;
  }
  if (wireType === 2) {
    const len = readVarint(buf, offset);
    if (!len) return null;
    const next = len.nextOffset + len.value;
    return next <= buf.length ? next : null;
  }
  if (wireType === 5) {
    return offset + 4 <= buf.length ? offset + 4 : null;
  }
  return null;
}

function decodeTimestampSeconds(buf: Buffer): number | null {
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) break;
    pos = tag.nextOffset;
    const fieldNum = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    if (fieldNum === 1 && wireType === 0) {
      const sec = readVarint(buf, pos);
      return sec ? sec.value : null;
    }
    const next = skipWireField(buf, pos, wireType);
    if (next === null) break;
    pos = next;
  }
  return null;
}

export function decodeGrokCreditsFrame(buffer: Buffer): { percentUsed: number; resetAt: string | null } | null {
  if (!buffer || buffer.length < 5) return null;
  try {
    let frameOffset = 0;
    while (frameOffset + 5 <= buffer.length) {
      const flags = buffer[frameOffset];
      const payloadLength = buffer.readUInt32BE(frameOffset + 1);
      const frameEnd = frameOffset + 5 + payloadLength;
      if (frameEnd > buffer.length) return null;

      if ((flags & 0x80) !== 0) {
        frameOffset = frameEnd;
        continue;
      }

      const payload = buffer.subarray(frameOffset + 5, frameEnd);
      let offset = 0;
      let ratio: number | null = null;
      let resetAtStr: string | null = null;

      while (offset < payload.length) {
        const tag = readVarint(payload, offset);
        if (!tag) break;
        offset = tag.nextOffset;
        const fieldNum = tag.value >>> 3;
        const wireType = tag.value & 0x7;

        if (fieldNum === 1 && wireType === 2) {
          const len = readVarint(payload, offset);
          if (!len || len.nextOffset + len.value > payload.length) break;
          const sub = payload.subarray(len.nextOffset, len.nextOffset + len.value);
          offset = len.nextOffset + len.value;

          let subOff = 0;
          while (subOff < sub.length) {
            const subTag = readVarint(sub, subOff);
            if (!subTag) break;
            subOff = subTag.nextOffset;
            const sField = subTag.value >>> 3;
            const sWire = subTag.value & 0x7;

            if (sField === 1 && sWire === 5 && subOff + 4 <= sub.length) {
              ratio = sub.readFloatLE(subOff);
              subOff += 4;
            } else if (sField === 1 && sWire === 1 && subOff + 8 <= sub.length) {
              ratio = sub.readDoubleLE(subOff);
              subOff += 8;
            } else if (sField === 5 && sWire === 2) {
              const tLen = readVarint(sub, subOff);
              if (!tLen || tLen.nextOffset + tLen.value > sub.length) break;
              const tBuf = sub.subarray(tLen.nextOffset, tLen.nextOffset + tLen.value);
              subOff = tLen.nextOffset + tLen.value;
              const sec = decodeTimestampSeconds(tBuf);
              if (sec !== null && Number.isFinite(sec) && sec > 0) {
                resetAtStr = new Date(sec * 1000).toISOString();
              }
            } else {
              const next = skipWireField(sub, subOff, sWire);
              if (next === null) break;
              subOff = next;
            }
          }
        } else {
          const next = skipWireField(payload, offset, wireType);
          if (next === null) break;
          offset = next;
        }
      }

      if (ratio !== null && Number.isFinite(ratio) && ratio >= 0) {
        const normalizedPct = ratio <= 1 ? ratio * 100 : ratio;
        return {
          percentUsed: Math.min(100, Math.round(normalizedPct)),
          resetAt: resetAtStr,
        };
      }

      frameOffset = frameEnd;
    }

    return null;
  } catch {
    return null;
  }
}
