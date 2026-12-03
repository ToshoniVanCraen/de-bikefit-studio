import 'server-only';
import type { McpTool } from '../types';
import { blocksTools } from './blocks';
import { bookingsTools } from './bookings';
import { insightTools } from './insight';
import { mediaTools } from './media';
import { navigationTools } from './navigation';
import { offerTools } from './offer';
import { pagesTools } from './pages';
import { providersTools } from './providers';
import { redirectsTools } from './redirects';
import { settingsTools } from './settings';

/** Every MCP tool, in the order `tools/list` shows them (`docs/mcp.md`). */
export const MCP_TOOLS: readonly McpTool[] = [
  ...insightTools,
  ...pagesTools,
  ...blocksTools,
  ...mediaTools,
  ...navigationTools,
  ...redirectsTools,
  ...settingsTools,
  ...offerTools,
  ...providersTools,
  ...bookingsTools,
];
