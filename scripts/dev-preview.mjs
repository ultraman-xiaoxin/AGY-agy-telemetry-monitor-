/**
 * Launch the Telemetry Monitor dashboard in standalone HTTP preview mode.
 */
import { createTelemetrySidecar } from '../sidecars/telemetry_panel/main.mjs';

const port = Number(process.env.PORT || 4189);
const { app } = await createTelemetrySidecar({
  standalone: true,
  port,
  host: '127.0.0.1',
  enrich: false,
});
await app.run();
console.log(`AGY Telemetry Monitor preview running at http://127.0.0.1:${app.boundPort}/`);
