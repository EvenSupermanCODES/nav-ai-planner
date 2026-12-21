import { config } from './config.js';
import { createApp } from './app.js';

const app = createApp();
app.listen(config.PORT, '127.0.0.1', () => {
  console.log(`Server listening on http://127.0.0.1:${config.PORT} (maps=${config.MAPS_MODE}, llm=${config.LLM_MODE})`);
});