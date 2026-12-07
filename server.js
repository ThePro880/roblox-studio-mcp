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
  version: "2.1.0"
});

// ==================== 1. SCRIPTS & INSPECTION ====================

server.tool(
  "upsert_script",
  "Create or overwrite a Script, LocalScript, or ModuleScript at the specified parent path (e.g., game.ServerScriptService).",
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
  "patch_script",
  "Replace an exact code snippet inside an existing Script, LocalScript, or ModuleScript without rewriting the entire file.",
  {
    path: z.string(),
    find_code: z.string(),
    replace_code: z.string(),
    replace_all: z.boolean().default(false)
  },
  async ({ path, find_code, replace_code, replace_all }) =>
    sendToStudio("patch_script", {
      path,
      findCode: find_code,
      replaceCode: replace_code,
      replaceAll: replace_all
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
  "manage_instance",
  "Create a Folder/Instance, clone, move (reparent), rename, or destroy an existing instance in the explorer.",
  {
    operation: z.enum(["create", "clone", "move", "rename", "destroy"]),
    path: z.string(),
    new_parent_path: z.string().optional(),
    new_name: z.string().optional(),
    class_name: z.string().default("Folder")
  },
  async ({ operation, path, new_parent_path, new_name, class_name }) =>
    sendToStudio("manage_instance", {
      operation,
      path,
      newParentPath: new_parent_path,
      newName: new_name,
      className: class_name
    })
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

server.tool(
  "create_networking",
  "Create one or more RemoteEvent, RemoteFunction, BindableEvent, or BindableFunction instances in ReplicatedStorage (or any parent path).",
  {
    parent_path: z.string().default("game.ReplicatedStorage"),
    folder_name: z.string().optional(),
    events: z.array(z.object({
      name: z.string(),
      class_name: z.enum(["RemoteEvent", "RemoteFunction", "BindableEvent", "BindableFunction"]).default("RemoteEvent")
    }))
  },
  async ({ parent_path, folder_name, events }) =>
    sendToStudio("create_networking", {
      parentPath: parent_path,
      folderName: folder_name,
      events
    })
);

// ==================== 2. 3D BUILDING, CSG, MESH FUSION & TERRAIN ====================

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
  "Perform solid modeling Union or Subtract operations between specific BaseParts in the workspace.",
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
  "merge_parts_to_mesh",
  "Merge an entire Model, Folder, or list of BaseParts into a single unified solid mesh/PartOperation while preserving individual part colors and materials.",
  {
    target_path: z.string().optional(),
    part_paths: z.array(z.string()).optional(),
    result_name: z.string().default("MergedMesh"),
    parent_path: z.string().optional(),
    preserve_colors: z.boolean().default(true),
    destroy_originals: z.boolean().default(true)
  },
  async ({ target_path, part_paths, result_name, parent_path, preserve_colors, destroy_originals }) =>
    sendToStudio("merge_parts_to_mesh", {
      targetPath: target_path,
      partPaths: part_paths,
      resultName: result_name,
      parentPath: parent_path,
      preserveColors: preserve_colors,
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

// ==================== 3. PHYSICS, RIGS & GAMEPLAY ====================

server.tool(
  "weld_model",
  "Automatically weld all BaseParts inside a Model together using WeldConstraints so it can be unanchored safely.",
  {
    model_path: z.string(),
    unanchor_parts: z.boolean().default(false)
  },
  async ({ model_path, unanchor_parts }) =>
    sendToStudio("weld_model", {
      modelPath: model_path,
      unanchorParts: unanchor_parts
    })
);

server.tool(
  "create_constraint",
  "Create a physics constraint (WeldConstraint, HingeConstraint, PrismaticConstraint, SpringConstraint, RopeConstraint, AlignPosition, AlignOrientation) between two BaseParts with automatic Attachments.",
  {
    constraint_type: z.enum([
      "WeldConstraint",
      "HingeConstraint",
      "PrismaticConstraint",
      "SpringConstraint",
      "RopeConstraint",
      "AlignPosition",
      "AlignOrientation"
    ]),
    part0_path: z.string(),
    part1_path: z.string(),
    name: z.string().optional(),
    attachment0_offset: z.array(z.number()).default([0, 0, 0]),
    attachment1_offset: z.array(z.number()).default([0, 0, 0]),
    properties_json: z.string().default("{}")
  },
  async ({ constraint_type, part0_path, part1_path, name, attachment0_offset, attachment1_offset, properties_json }) => {
    const parsed = parseJsonSafe(properties_json, "properties_json");
    if (!parsed.ok) return parsed.error;
    return sendToStudio("create_constraint", {
      constraintType: constraint_type,
      part0Path: part0_path,
      part1Path: part1_path,
      name,
      attachment0Offset: attachment0_offset,
      attachment1Offset: attachment1_offset,
      properties: parsed.data
    });
  }
);

server.tool(
  "set_collision_groups",
  "Register PhysicsService collision groups, configure whether two groups collide, and optionally assign parts/models to a group.",
  {
    group_name: z.string(),
    collide_with_group: z.string().optional(),
    can_collide: z.boolean().default(false),
    assign_target_path: z.string().optional()
  },
  async ({ group_name, collide_with_group, can_collide, assign_target_path }) =>
    sendToStudio("set_collision_groups", {
      groupName: group_name,
      collideWithGroup: collide_with_group,
      canCollide: can_collide,
      assignTargetPath: assign_target_path
    })
);

server.tool(
  "spawn_rig",
  "Spawn a standard R15 or R6 humanoid rig (or load a Roblox UserId avatar) in the workspace for NPCs, enemies, or testing.",
  {
    rig_type: z.enum(["R15", "R6"]).default("R15"),
    name: z.string().default("DummyRig"),
    position: z.array(z.number()).default([0, 5, 0]),
    user_id: z.number().optional(),
    parent_path: z.string().default("game.Workspace")
  },
  async ({ rig_type, name, position, user_id, parent_path }) =>
    sendToStudio("spawn_rig", {
      rigType: rig_type,
      name,
      position,
      userId: user_id,
      parentPath: parent_path
    })
);

server.tool(
  "manage_animations",
  "Create an Animation instance with an AnimationId inside a target parent, or generate a ready-to-use TweenService motion script for a part/model.",
  {
    mode: z.enum(["animation_asset", "tween_script"]),
    parent_path: z.string(),
    name: z.string().default("CustomAnimation"),
    animation_id: z.string().optional(),
    target_path: z.string().optional(),
    goal_properties_json: z.string().default("{}"),
    duration: z.number().default(1.5),
    loop: z.boolean().default(true),
    reverses: z.boolean().default(true)
  },
  async ({ mode, parent_path, name, animation_id, target_path, goal_properties_json, duration, loop, reverses }) => {
    const parsed = parseJsonSafe(goal_properties_json, "goal_properties_json");
    if (!parsed.ok) return parsed.error;
    return sendToStudio("manage_animations", {
      mode,
      parentPath: parent_path,
      name,
      animationId: animation_id,
      targetPath: target_path,
      goalProperties: parsed.data,
      duration,
      loop,
      reverses
    });
  }
);

server.tool(
  "create_tool",
  "Create a usable Roblox Tool with a Handle (and optional extra parts or activation script) inside StarterPack, ReplicatedStorage, or Workspace.",
  {
    name: z.string(),
    parent_path: z.string().default("game.StarterPack"),
    handle_size: z.array(z.number()).default([1, 1, 3]),
    handle_color: z.array(z.number()).default([200, 200, 200]),
    handle_material: z.string().default("SmoothPlastic"),
    grip_position: z.array(z.number()).default([0, 0, 0]),
    tool_tip: z.string().optional(),
    activation_code: z.string().optional()
  },
  async ({ name, parent_path, handle_size, handle_color, handle_material, grip_position, tool_tip, activation_code }) =>
    sendToStudio("create_tool", {
      name,
      parentPath: parent_path,
      handleSize: handle_size,
      handleColor: handle_color,
      handleMaterial: handle_material,
      gripPosition: grip_position,
      toolTip: tool_tip,
      activationCode: activation_code
    })
);

server.tool(
  "setup_teams_and_spawns",
  "Create Teams in game.Teams and optionally create matching SpawnLocations in Workspace.",
  {
    teams: z.array(z.object({
      name: z.string(),
      brick_color: z.string(),
      auto_assignable: z.boolean().default(true),
      spawn_position: z.array(z.number()).optional()
    }))
  },
  async ({ teams }) => sendToStudio("setup_teams_and_spawns", { teams })
);

// ==================== 4. ATMOSPHERE, AUDIO, UI & STUDIO CONTROL ====================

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

server.tool(
  "configure_soundscape",
  "Create a SoundGroup in SoundService with optional Reverb/Echo effects and an ambient background Sound.",
  {
    group_name: z.string().default("AmbientGroup"),
    volume: z.number().default(0.5),
    reverb_preset: z.string().optional(),
    ambient_sound_id: z.string().optional(),
    ambient_sound_name: z.string().default("BackgroundMusic"),
    looped: z.boolean().default(true)
  },
  async ({ group_name, volume, reverb_preset, ambient_sound_id, ambient_sound_name, looped }) =>
    sendToStudio("configure_soundscape", {
      groupName: group_name,
      volume,
      reverbPreset: reverb_preset,
      ambientSoundId: ambient_sound_id,
      ambientSoundName: ambient_sound_name,
      looped
    })
);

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
  "control_playtest",
  "Start or stop a Studio playtest session programmatically (Play Solo, Run Server, or Stop).",
  {
    action: z.enum(["play", "run", "stop"])
  },
  async ({ action }) => sendToStudio("control_playtest", { mode: action })
);

server.tool(
  "place_stats",
  "Return performance and hierarchy metrics for the current place (total BaseParts, Models, Scripts, Lights, and Constraints).",
  {},
  async () => sendToStudio("place_stats", {})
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