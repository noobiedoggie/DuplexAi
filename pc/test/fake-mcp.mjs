// A tiny MCP server for tests: pretends to be a 3D app with a scene.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const objects = ['Cube'];
const server = new McpServer({ name: 'fake-3d', version: '1.0.0' });
server.registerTool('get_scene_info', { description: 'List the objects in the scene' }, async () => ({ content: [{ type: 'text', text: 'Objects: ' + objects.join(', ') }] }));
server.registerTool('add_object', { description: 'Add an object to the scene', inputSchema: { name: z.string(), size: z.number().optional() } },
  async ({ name }) => { objects.push(name); return { content: [{ type: 'text', text: `Added ${name}` }] }; });
await server.connect(new StdioServerTransport());
