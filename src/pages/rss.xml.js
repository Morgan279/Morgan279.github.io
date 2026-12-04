import rss from '@astrojs/rss';

export function GET(context) {
  return rss({
    title: 'Morgan279 · Systems Engineering Notes',
    description: 'Empirical measurements and storage/systems engineering notes on data infrastructure and long-horizon agent runtimes.',
    site: context.site,
    items: [
      {
        title: "How 4.2 MB of PNGs Became 62.66 MB in Codex Session Logs (and Why zstd Didn't Save It)",
        pubDate: new Date('2026-12-04'),
        description: "Measuring write amplification and zstd's 2 MiB window cliff on codex-cli 0.174.0, building a persistence-boundary CAS prototype (-91.7% hot disk, -97.9% SQLite), and fixing the concurrent GC ABA race.",
        link: '/posts/long-horizon-agent-session-storage/',
      },
    ],
  });
}
