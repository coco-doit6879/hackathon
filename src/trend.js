// Social-listening trend: sentiment counts per hour bucket + net sentiment + the hour's top topic.
const SENTS = ["negative", "mixed", "neutral", "positive"];

/**
 * @param items      processed items (store)
 * @param hours      how many hourly buckets to return, ending with the current hour
 * @param tzOffset   browser's getTimezoneOffset() in minutes, so buckets start on local whole hours
 */
export function sentimentTrend(items, { hours = 24, tzOffset = 0, now = Date.now() } = {}) {
  const H = 3_600_000;
  const shift = -tzOffset * 60_000; // local = utc + shift
  const currentStart = Math.floor((now + shift) / H) * H - shift;
  const buckets = Array.from({ length: hours }, (_, k) => {
    const start = currentStart - (hours - 1 - k) * H;
    return { start: new Date(start).toISOString(), counts: Object.fromEntries(SENTS.map((s) => [s, 0])), total: 0, topics: {} };
  });
  const first = currentStart - (hours - 1) * H;
  for (const it of items) {
    if (it.decision?.action === "ignore") continue; // spam / tags don't count as sentiment
    const t = Date.parse(it.input.created_at);
    if (t < first || t >= currentStart + H) continue;
    const b = buckets[Math.floor((t - first) / H)];
    b.counts[it.analysis.sentiment]++;
    b.total++;
    b.topics[it.analysis.topic] = (b.topics[it.analysis.topic] || 0) + 1;
  }
  for (const b of buckets) {
    b.net = b.total ? Number(((b.counts.positive - b.counts.negative) / b.total).toFixed(2)) : null;
    b.negative_share = b.total ? Number(((b.counts.negative + b.counts.mixed) / b.total).toFixed(2)) : 0;
    b.top_topic = Object.entries(b.topics).sort((a, c) => c[1] - a[1])[0]?.[0] || null;
    delete b.topics;
  }
  // Headline: the most negative hour that has enough volume to mean something
  const negCount = (b) => b.counts.negative + b.counts.mixed;
  const worst = buckets.filter((b) => b.total >= 3).sort((a, b) => negCount(b) - negCount(a) || b.negative_share - a.negative_share)[0];
  const total = buckets.reduce((s, b) => s + b.total, 0);
  return { hours, buckets, total, worst: worst && worst.negative_share >= 0.5 ? worst : null };
}
