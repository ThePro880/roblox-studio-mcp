import http from "node:http";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const PORT = 28888;
const commandQueue = [];
const waiters = [];
const pendingWaiters = new Map();

// Local HTTP bridge that runs on-demand while the MCP client is active
const httpServer = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/poll") {
    if (commandQueue.length > 0) {
      const cmd = commandQueue.shift();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cmd));
      return;
    }

    const timer = setTimeout(() => {
      const idx = waiters.indexOf(onCommand);
      if (idx !== -1) waiters.splice(idx, 1);
      res.writeHead(204);
      res.end();
    }, 4000);

    const onCommand = (cmd) => {
      clearTimeout(timer);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cmd));
    };

    waiters.push(onCommand);
    return;
  }

  if (req.method === "POST" && req.url === "/result") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body);
        const resolver = pendingWaiters.get(parsed.id);
        if (resolver) {
          pendingWaiters.delete(parsed.id);
          resolver(parsed);
        }
      } catch {}
      res.writeHead(200);
      res.end();
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

function dispatchCommand(cmd) {
  if (waiters.length > 0) {
    const nextWaiter = waiters.shift();
    nextWaiter(cmd);
  } else {
    commandQueue.push(cmd);
  }
}

function sendToStudio(action, payload, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingWaiters.delete(id);
      resolve({
        content: [{
          type: "text",
          text: "Error: Request timed out. Make sure Roblox Studio is open and the 'Connect MCP' plugin button is enabled."
        }]
      });
    }, timeoutMs);

    pendingWaiters.set(id, (result) => {
      clearTimeout(timer);
      resolve({
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      });
    });

    dispatchCommand({ id, action, payload });
  });
}

function parseJsonSafe(raw, label) {
  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch (err) {
    return {
      ok: false,
      error: {
        content: [{ type: "text", text: `Invalid JSON in ${label}: ${err.message}` }]
      }
    };
  }
}

const server = new McpServer({
  name: "roblox-studio-mcp",
  version: "2.0.0"
});

// ==================== 1. SCRIPTS & INSPECTION ====================

server.tool(
  "upsert_script",
  "Create or update a Script, LocalScript, or ModuleScript at the specified parent path (e.g., game.ServerScriptService).",
  {
    parent_path: z.string(),
    name: z.string(),
    script_type: z.enum(["Script", "LocalScript", "ModuleScript"]),
    source: z.string(),
    run_context: z.enum(["Legacy", "Server", "Client", "Plugin"]).default("Legacy")
  },
  async ({ parent_path, name, script_type, source, run_context }) =>
    sendToStudio("upsert_script", {
      parentPath: parent_path,
      name,
      scriptType: script_type,
      source,
      runContext: run_context
    })
);

server.tool(
  "read_script",
  "Read and return the full source code of an existing Script, LocalScript, or ModuleScript.",
  {
    path: z.string()
  },
  async ({ path }) => sendToStudio("read_script", { path })
);

server.tool(
  "search_scripts",
  "Search for text, function names, or events across all scripts in the place and return matching file paths and line numbers.",
  {
    query: z.string(),
    root_path: z.string().default("game"),
    case_sensitive: z.boolean().default(false),
    max_results: z.number().default(50)
  },
  async ({ query, root_path, case_sensitive, max_results }) =>
    sendToStudio("search_scripts", {
      query,
      rootPath: root_path,
      caseSensitive: case_sensitive,
      maxResults: max_results
    })
);

server.tool(
  "get_selection",
  "Return the instances currently selected by the user in Roblox Studio.",
  {},
  async () => sendToStudio("get_selection", {})
);

server.tool(
  "read_output_logs",
  "Read recent messages, warnings, or errors from the Roblox Studio Output window.",
  {
    level: z.enum(["all", "warnings", "errors"]).default("errors"),
    limit: z.number().default(30)
  },
  async ({ level, limit }) =>
    sendToStudio("read_output_logs", { level, limit })
);

server.tool(
  "inspect_instances",
  "List the instance hierarchy tree starting from a given path (e.g., game.Workspace or game.Lighting).",
  {
    path: z.string().default("game"),
    depth: z.number().default(2)
  },
  async ({ path, depth }) =>
    sendToStudio("inspect_tree", { path, depth })
);

server.tool(
  "modify_properties",
  "Modify properties, attributes, and CollectionService tags of an existing instance. Supports Color3 [r,g,b], Vector3 [x,y,z], UDim2 [sx,ox,sy,oy], and Enum strings.",
  {
    path: z.string(),
    properties_json: z.string().default("{}"),
    attributes_json: z.string().default("{}"),
    add_tags: z.array(z.string()).default([]),
    remove_tags: z.array(z.string()).default([])
  },
  async ({ path, properties_json, attributes_json, add_tags, remove_tags }) => {
    const props = parseJsonSafe(properties_json, "properties_json");
    if (!props.ok) return props.error;
    const attrs = parseJsonSafe(attributes_json, "attributes_json");
    if (!attrs.ok) return attrs.error;
    return sendToStudio("modify_properties", {
      path,
      properties: props.data,
      attributes: attrs.data,
      addTags: add_tags,
      removeTags: remove_tags
    });
  }
);

// ==================== 2. 3D BUILDING, TERRAIN & LIGHTING ====================

server.tool(
  "build_detailed_model",
  "Build a detailed Model from a JSON array of parts (Part, WedgePart, CornerWedgePart, MeshPart).",
  {
    name: z.string(),
    parts_json: z.string(),
    parent_path: z.string().default("game.Workspace")
  },
  async ({ name, parts_json, parent_path }) => {
    const parsed = parseJsonSafe(parts_json, "parts_json");
    if (!parsed.ok) return parsed.error;
    return sendToStudio("build_model", {
      name,
      parentPath: parent_path,
      parts: parsed.data
    });
  }
);

server.tool(
  "csg_operation",
  "Perform solid modeling Union or Subtract operations between existing BaseParts in the workspace.",
  {
    operation: z.enum(["Union", "Subtract"]),
    main_part_path: z.string(),
    other_part_paths: z.array(z.string()),
    result_name: z.string().optional(),
    destroy_originals: z.boolean().default(true)
  },
  async ({ operation, main_part_path, other_part_paths, result_name, destroy_originals }) =>
    sendToStudio("csg_operation", {
      operation,
      mainPartPath: main_part_path,
      otherPartPaths: other_part_paths,
      name: result_name,
      destroyOriginals: destroy_originals
    })
);

server.tool(
  "insert_asset",
  "Insert a Roblox model, mesh, or asset by its AssetId and place it at the specified parent path and position.",
  {
    asset_id: z.string(),
    parent_path: z.string().default("game.Workspace"),
    name: z.string().optional(),
    position: z.array(z.number()).optional()
  },
  async ({ asset_id, parent_path, name, position }) =>
    sendToStudio("insert_asset", {
      assetId: asset_id,
      parentPath: parent_path,
      name,
      position
    })
);

server.tool(
  "edit_terrain",
  "Create or clear terrain (Water, Grass, Rock, Sand, Snow, etc.) using geometric shapes in Workspace.Terrain.",
  {
    shape: z.enum(["Block", "Ball", "Cylinder", "Wedge", "Clear"]),
    material: z.string().default("Grass"),
    position: z.array(z.number()).default([0, 0, 0]),
    size: z.array(z.number()).default([20, 10, 20]),
    rotation: z.array(z.number()).default([0, 0, 0]),
    radius: z.number().default(12),
    height: z.number().default(10),
    clear_all: z.boolean().default(false)
  },
  async ({ shape, material, position, size, rotation, radius, height, clear_all }) =>
    sendToStudio("edit_terrain", {
      shape,
      material,
      position,
      size,
      rotation,
      radius,
      height,
      clearAll: clear_all
    })
);

server.tool(
  "clone_pattern",
  "Clone a Model or BasePart in a line, grid, circle, or random scatter pattern with optional random rotation and scale.",
  {
    source_path: z.string(),
    pattern: z.enum(["line", "grid", "circle", "random"]),
    count: z.number().default(5),
    parent_path: z.string().optional(),
    origin: z.array(z.number()).optional(),
    spacing: z.array(z.number()).default([10, 0, 10]),
    columns: z.number().optional(),
    radius: z.number().default(20),
    random_area: z.array(z.number()).default([60, 60]),
    random_rotation: z.boolean().default(false),
    scale_range: z.array(z.number()).optional()
  },
  async (args) =>
    sendToStudio("clone_pattern", {
      sourcePath: args.source_path,
      pattern: args.pattern,
      count: args.count,
      parentPath: args.parent_path,
      origin: args.origin,
      spacing: args.spacing,
      columns: args.columns,
      radius: args.radius,
      areaSize: args.random_area,
      randomRotation: args.random_rotation,
      scaleRange: args.scale_range
    })
);

server.tool(
  "set_skybox",
  "Replace the Sky instance in Lighting with the 6 skybox textures (numeric AssetId or rbxassetid://...).",
  {
    bk: z.string(),
    dn: z.string(),
    ft: z.string(),
    lf: z.string(),
    rt: z.string(),
    up: z.string(),
    star_count: z.number().default(3000),
    celestial_bodies: z.boolean().default(true)
  },
  async ({ bk, dn, ft, lf, rt, up, star_count, celestial_bodies }) =>
    sendToStudio("set_skybox", {
      SkyboxBk: bk,
      SkyboxDn: dn,
      SkyboxFt: ft,
      SkyboxLf: lf,
      SkyboxRt: rt,
      SkyboxUp: up,
      StarCount: star_count,
      CelestialBodiesShown: celestial_bodies
    })
);

server.tool(
  "configure_atmosphere",
  "Configure Lighting properties and post-processing effects (Atmosphere, BloomEffect, SunRaysEffect, ColorCorrectionEffect, DepthOfFieldEffect) via JSON.",
  {
    lighting_json: z.string().default("{}"),
    atmosphere_json: z.string().optional(),
    bloom_json: z.string().optional(),
    sunrays_json: z.string().optional(),
    color_correction_json: z.string().optional(),
    depth_of_field_json: z.string().optional()
  },
  async (args) => {
    const payload = {};
    const fields = [
      ["lighting", args.lighting_json],
      ["Atmosphere", args.atmosphere_json],
      ["BloomEffect", args.bloom_json],
      ["SunRaysEffect", args.sunrays_json],
      ["ColorCorrectionEffect", args.color_correction_json],
      ["DepthOfFieldEffect", args.depth_of_field_json]
    ];
    for (const [key, raw] of fields) {
      if (raw !== undefined) {
        const parsed = parseJsonSafe(raw, key);
        if (!parsed.ok) return parsed.error;
        payload[key] = parsed.data;
      }
    }
    return sendToStudio("configure_atmosphere", payload);
  }
);

// ==================== 3. UI, EFFECTS, CAMERA & RAW LUAU ====================

server.tool(
  "build_ui",
  "Create a complete GUI hierarchy (ScreenGui, Frame, TextButton, ScrollingFrame, UICorner, UIStroke, UIListLayout, etc.) from JSON.",
  {
    ui_tree_json: z.string(),
    parent_path: z.string().default("game.StarterGui")
  },
  async ({ ui_tree_json, parent_path }) => {
    const parsed = parseJsonSafe(ui_tree_json, "ui_tree_json");
    if (!parsed.ok) return parsed.error;
    return sendToStudio("build_ui", {
      parentPath: parent_path,
      tree: parsed.data
    });
  }
);

server.tool(
  "add_effect_or_prompt",
  "Add or update a light, particle emitter, beam, sound, or ProximityPrompt inside an instance.",
  {
    parent_path: z.string(),
    effect_type: z.enum([
      "PointLight",
      "SpotLight",
      "SurfaceLight",
      "ParticleEmitter",
      "Beam",
      "Sound",
      "ProximityPrompt"
    ]),
    name: z.string().optional(),
    properties_json: z.string().default("{}")
  },
  async ({ parent_path, effect_type, name, properties_json }) => {
    const parsed = parseJsonSafe(properties_json, "properties_json");
    if (!parsed.ok) return parsed.error;
    return sendToStudio("add_effect_or_prompt", {
      parentPath: parent_path,
      className: effect_type,
      name,
      properties: parsed.data
    });
  }
);

server.tool(
  "focus_camera",
  "Move the Roblox Studio viewport camera to focus directly on a target Model or BasePart.",
  {
    target_path: z.string(),
    distance: z.number().optional()
  },
  async ({ target_path, distance }) =>
    sendToStudio("focus_camera", { targetPath: target_path, distance })
);

server.tool(
  "run_luau",
  "Execute raw Luau code directly inside Roblox Studio for any API not covered by dedicated tools.",
  {
    code: z.string()
  },
  async ({ code }) => sendToStudio("run_luau", { code })
);

httpServer.listen(PORT, "127.0.0.1");

const transport = new StdioServerTransport();
await server.connect(transport);