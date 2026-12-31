// Copyright 2003-2005 Colin Percival. All rights reserved.
// Ported from bsdiff 4.3 (bsdiff.c). See LICENSE in this directory.
//
// Port of internal/bsdiff/qsufsort.go. I and V are int32 arrays; the
// arithmetic stays in number, which agrees with Go's int32 for every
// input under the 1 GiB cap in bsdiff.ts except the doubling of h past
// 2^30 near that cap, where Go's int32 wraps and this port does not
// (unreachable in tests; the reference matcher is not the production
// path).

// qsufsort fills I with the suffix array of old (Larsson-Sadakane),
// using V as scratch space. Both arrays must have old.length+1 entries.
export function qsufsort(I: Int32Array, V: Int32Array, old: Uint8Array): void {
  const oldsize = old.length;

  const buckets = new Int32Array(256);
  for (const b of old) {
    buckets[b]++;
  }
  for (let i = 1; i < 256; i++) {
    buckets[i] += buckets[i - 1];
  }
  for (let i = 255; i > 0; i--) {
    buckets[i] = buckets[i - 1];
  }
  buckets[0] = 0;

  for (let i = 0; i < oldsize; i++) {
    buckets[old[i]]++;
    I[buckets[old[i]]] = i;
  }
  I[0] = oldsize;
  for (let i = 0; i < oldsize; i++) {
    V[i] = buckets[old[i]];
  }
  V[oldsize] = 0;
  for (let i = 1; i < 256; i++) {
    if (buckets[i] === buckets[i - 1] + 1) {
      I[buckets[i]] = -1;
    }
  }
  I[0] = -1;

  for (let h = 1; I[0] !== -(oldsize + 1); h += h) {
    let length = 0;
    let i = 0;
    while (i < oldsize + 1) {
      if (I[i] < 0) {
        length -= I[i];
        i -= I[i];
      } else {
        if (length !== 0) {
          I[i - length] = -length;
        }
        length = V[I[i]] + 1 - i;
        split(I, V, i, length, h);
        i += length;
        length = 0;
      }
    }
    if (length !== 0) {
      I[i - length] = -length;
    }
  }

  for (let i = 0; i < oldsize + 1; i++) {
    I[V[i]] = i;
  }
}

function split(I: Int32Array, V: Int32Array, start: number, length: number, h: number): void {
  if (length < 16) {
    for (let k = start; k < start + length; ) {
      let j = 1;
      let x = V[I[k] + h];
      for (let i = 1; k + i < start + length; i++) {
        if (V[I[k + i] + h] < x) {
          x = V[I[k + i] + h];
          j = 0;
        }
        if (V[I[k + i] + h] === x) {
          const swap = I[k + j];
          I[k + j] = I[k + i];
          I[k + i] = swap;
          j++;
        }
      }
      for (let i = 0; i < j; i++) {
        V[I[k + i]] = k + j - 1;
      }
      if (j === 1) {
        I[k] = -1;
      }
      k += j;
    }
    return;
  }

  const x = V[I[start + Math.floor(length / 2)] + h];
  let jj = 0;
  let kk = 0;
  for (let i = start; i < start + length; i++) {
    if (V[I[i] + h] < x) {
      jj++;
    }
    if (V[I[i] + h] === x) {
      kk++;
    }
  }
  jj += start;
  kk += jj;

  let i = start;
  let j = 0;
  let k = 0;
  while (i < jj) {
    if (V[I[i] + h] < x) {
      i++;
    } else if (V[I[i] + h] === x) {
      const swap = I[i];
      I[i] = I[jj + j];
      I[jj + j] = swap;
      j++;
    } else {
      const swap = I[i];
      I[i] = I[kk + k];
      I[kk + k] = swap;
      k++;
    }
  }

  while (jj + j < kk) {
    if (V[I[jj + j] + h] === x) {
      j++;
    } else {
      const swap = I[jj + j];
      I[jj + j] = I[kk + k];
      I[kk + k] = swap;
      k++;
    }
  }

  if (jj > start) {
    split(I, V, start, jj - start, h);
  }

  for (let i2 = 0; i2 < kk - jj; i2++) {
    V[I[jj + i2]] = kk - 1;
  }
  if (jj === kk - 1) {
    I[jj] = -1;
  }

  if (start + length > kk) {
    split(I, V, kk, start + length - kk, h);
  }
}
