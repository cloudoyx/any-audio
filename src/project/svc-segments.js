// All boundaries are integer frames on the original material's clock.
export function segmentCuts(channels, rate, phrases = []) {
  const frames = channels[0].length
  const cuts = [0]
  const hop = Math.round(rate * 0.02)
  const anchors = (phrases ?? []).flatMap(p => [p.materialStart,p.materialEnd])
    .filter(Number.isFinite).map(t => Math.round(t*rate))
  function cost(at, target) {
    let energy = 0
    for (const c of channels) {
      for (let i=at-2*hop; i<at+2*hop; i+=4) energy += c[i]*c[i]
    }
    // Prefer quiet pauses, with a small bias against very uneven lengths.
    return Math.log(1e-7 + energy/(hop*channels.length)) + Math.abs(at-target)/rate*0.3
  }
  while (frames - cuts.at(-1) > 21*rate) {
    const start = cuts.at(-1)
    const target = start + 17*rate
    const end = Math.min(start + 20*rate, frames - 6*rate)
    const candidates = anchors.filter(i => i >= start + 12*rate && i <= end)
    if (!candidates.length) {
      for (let i=start+14*rate; i<=end; i+=hop) candidates.push(i)
    }
    let best = Infinity, cut = target
    for (const i of candidates) {
      const value = cost(i,target)
      if (value < best) { best = value; cut = i }
    }
    cuts.push(cut)
  }
  return [...cuts,frames]
}

export function validCuts(cuts, frames, rate) {
  return Array.isArray(cuts) && cuts.length >= 2 && cuts[0] === 0 && cuts.at(-1) === frames &&
    cuts.every((n,i) => Number.isSafeInteger(n) && (!i ||
      (n-cuts[i-1] >= Math.min(frames,rate*5) && n-cuts[i-1] <= rate*30)))
}

// Neighbouring takes overlap by 40 ms. Only request both when the edit
// intersects the overlap. Keep one extra second of context at either end.
export function segmentJobs(cuts, spans, rate) {
  const frames = cuts.at(-1), half = Math.round(rate*0.02)
  const jobs = []
  for (let i=1;i<cuts.length;i++) {
    const start = Math.max(0,cuts[i-1]-half), end = Math.min(frames,cuts[i]+half)
    if (!spans.some(s => s.start < end && s.end > start)) continue
    jobs.push({start,end,left:Math.max(0,cuts[i-1]-rate),right:Math.min(frames,cuts[i]+rate),fade:start ? half*2 : 0})
  }
  return jobs
}

export function joinSegment(dest, take, {start,end,left,fade}) {
  for (let k=0;k<dest.length;k++) {
    const channel = dest[k], part = take[k]
    channel.set(part.subarray(start-left+fade,end-left),start+fade)
    for (let j=0;j<fade;j++) {
      const weight = (1-Math.cos(Math.PI*j/fade))/2
      channel[start+j] += (part[start-left+j]-channel[start+j])*weight
    }
  }
}
