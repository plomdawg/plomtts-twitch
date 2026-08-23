import { prisma } from "../db.js";
import { queueDepth, queueOldestAge, audioFiles, audioBytes } from "./registry.js";
import { channelLabel } from "./labels.js";

const NON_TERMINAL = ["PENDING", "HELD", "GENERATING", "READY", "PLAYING"] as const;

let lastDiskAt = 0;
let lastDisk = { files: 0, bytes: 0 };
const DISK_TTL_MS = 60_000;

/**
 * Pull-style gauges, refreshed on scrape rather than on a timer: no work
 * happens when nobody is watching, and the value is never staler than the
 * scrape interval.
 *
 * Everything here MUST be an indexed, bounded query. Prometheus in this homelab
 * uses a global scrape_timeout of 10s — a full-table COUNT(*) over a large
 * events table would time out the scrape, flap the target to up==0, and page
 * someone for a slow query. Disk usage is cached separately because a readdir
 * over thousands of MP3s is not a scrape-path operation.
 */
export async function refreshCollectedGauges(): Promise<void> {
  // Served by the (channelId, status, seq) index.
  const rows = await prisma.message.groupBy({
    by: ["channelId", "status"],
    where: { status: { in: NON_TERMINAL as unknown as never[] } },
    _count: { _all: true },
    _min: { createdAt: true },
  });

  queueDepth.reset();
  queueOldestAge.reset();

  const oldest = new Map<string, Date>();
  const channels = new Map<string, string>();

  for (const r of rows) {
    const ch = channelLabel(channels.get(r.channelId) ?? r.channelId);
    queueDepth.set({ channel: ch, state: String(r.status) }, r._count._all);
    const min = r._min.createdAt;
    if (min && (!oldest.has(ch) || min < oldest.get(ch)!)) oldest.set(ch, min);
  }
  const now = Date.now();
  for (const [ch, ts] of oldest) {
    queueOldestAge.set({ channel: ch }, (now - ts.getTime()) / 1000);
  }

  if (now - lastDiskAt > DISK_TTL_MS) {
    const agg = await prisma.audioAsset.aggregate({ _count: { _all: true }, _sum: { bytes: true } });
    lastDisk = { files: agg._count._all, bytes: Number(agg._sum.bytes ?? 0) };
    lastDiskAt = now;
  }
  audioFiles.set(lastDisk.files);
  audioBytes.set(lastDisk.bytes);
}
