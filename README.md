Roblox Studio MCP Server (Node.js + Luau Plugin)

MCP server in Node.js with a Roblox Studio Luau plugin. Works with Gemini CLI, Claude Code, Cursor, or any stdio MCP client, including Studio launched with Corestrap or Bloxstrap.

Tools included (31)

- Scripts & Inspection: `upsert_script`, `patch_script`, `read_script`, `search_scripts`, `read_output_logs`, `get_selection`, `inspect_instances`, `manage_instance`, `modify_properties`, `create_networking`
- 3D Building, CSG, Mesh Fusion & Terrain: `build_detailed_model`, `csg_operation` (Union/Subtract), `merge_parts_to_mesh`, `insert_asset`, `edit_terrain`, `clone_pattern` (line, grid, circle, random)
- Physics, Rigs & Gameplay: `weld_model`, `create_constraint` (Weld, Hinge, Prismatic, Spring, Rope, AlignPosition, AlignOrientation), `set_collision_groups`, `spawn_rig` (R15/R6/UserId), `manage_animations`, `create_tool`, `setup_teams_and_spawns`
- Atmosphere, Audio, UI & Studio Control: `set_skybox`, `configure_atmosphere` (Lighting, Atmosphere, Bloom, SunRays, ColorCorrection, DepthOfField), `configure_soundscape`, `build_ui`, `add_effect_or_prompt`, `focus_camera`, `control_playtest`, `place_stats`, `run_luau`

Installation

1. Install dependencies:
   ```bash
   npm install
   ```

2. Install the Roblox Studio plugin:
   Copy `GeminiMCPBridge.lua` into your local Roblox plugins folder:
   - Windows: `%LOCALAPPDATA%\Roblox\Plugins\GeminiMCPBridge.lua`
   - macOS: `~/Documents/Roblox/Plugins/GeminiMCPBridge.lua`

3. Add it to your MCP client (`settings.json`):
   ```json
   {
     "mcpServers": {
       "roblox_studio": {
         "command": "node",
         "args": ["C:\\path\\to\\roblox-mcp-js\\server.js"]
       }
     }
   }
   ```

4. Connect:
   Open Roblox Studio, go to Plugins > Connect MCP (allow HTTP access to `127.0.0.1` when prompted), and start your CLI.