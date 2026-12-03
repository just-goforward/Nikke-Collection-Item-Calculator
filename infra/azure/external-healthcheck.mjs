const endpoints = [
  'https://nikkecollection.com/',
  'https://nikkecollection.com/api/calendar',
  'https://collection-kit-forecast-interactions.tbvj159.workers.dev/health',
];

const results = await Promise.all(endpoints.map(async url => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    if (!response.ok) return `${url}: HTTP ${response.status}`;
  } catch (error) {
    return `${url}: ${error.name}`;
  }
}));
const failures = results.filter(Boolean);
if (failures.length) {
  process.exitCode = 1;
  const content = `Nikke healthcheck failed\n${failures.join('\n')}`;
  console.error(content);
  const webhook = process.env.DISCORD_ALERT_WEBHOOK_URL;
  if (webhook) {
    try {
      const response = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      if (!response.ok) console.error(`Discord: HTTP ${response.status}`);
    } catch (error) {
      console.error(`Discord: ${error.name}`);
    }
  } else {
    console.error('Dry run: no webhook configured.');
  }
}
