async function readCdpPort(ctx) {
  try {
    const s = await ctx.settings.get();
    const v = Number(s?.cdpPort ?? s?.settings?.cdpPort);
    if (Number.isInteger(v) && v >= 1 && v <= 65535) return v;
  } catch {}
  return 9333;
}

export async function activate(ctx) {
  let stopped = false;
  let timer = null;
  let prevFallbackRec = false;
  let lastFallbackText = '';
  let knownRecording = false;

  ctx.subscriptions.push(() => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  });

  ctx.subscriptions.push(
    ctx.commands.register({
      name: 'dictate',
      description: 'Начать или остановить диктовку в композер',
      async run() {
        await ctx.backend.call('toggleRecording', {}, { timeoutMs: 20000 });
      },
    })
  );

  try {
    const sub = ctx.session.onEvent((ev) => {
      if (!ev || ev.type !== 'turn.start' || !knownRecording) return;
      knownRecording = false;
      lastFallbackText = '';
      prevFallbackRec = false;
      void ctx.backend.call('stopAndClear', {}, { timeoutMs: 10000 }).catch(() => {});
    });
    ctx.subscriptions.push(sub);
  } catch {}

  let lastPort = 0;
  ctx.subscriptions.push(
    ctx.settings.onChange(() => {
      lastPort = 0;
    })
  );

  async function loop() {
    if (stopped) return;
    try {
      const port = await readCdpPort(ctx);
      if (port !== lastPort) {
        await ctx.backend.call('configure', { cdpPort: port }, { timeoutMs: 15000 });
        lastPort = port;
      }
      const s = await ctx.backend.call('poll', {}, { timeoutMs: 8000 });
      if (stopped || !s) return;

      const widgetMounted = s.widgetMounted === true;
      const rec = s.recording === true;
      knownRecording = rec;
      const text = typeof s.text === 'string' ? s.text : '';

      if (!widgetMounted) {
        if (rec) {
          if (text.length > 0 && text !== lastFallbackText) {
            lastFallbackText = text;
            await ctx.session.fillDraft({ text, mode: 'replace' }).catch(() => {});
          }
        } else if (prevFallbackRec) {
          if (text.length > 0 && text !== lastFallbackText) {
            await ctx.session.fillDraft({ text, mode: 'replace' }).catch(() => {});
          }
          lastFallbackText = text;
        }
      }
      prevFallbackRec = rec;
      if (!rec && widgetMounted) lastFallbackText = text;
    } catch {}

    if (!stopped) timer = setTimeout(loop, 150);
  }

  timer = setTimeout(loop, 100);
}
