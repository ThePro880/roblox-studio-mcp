local HttpService = game:GetService("HttpService")
local Lighting = game:GetService("Lighting")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local Selection = game:GetService("Selection")
local LogService = game:GetService("LogService")
local CollectionService = game:GetService("CollectionService")

local BASE_URL = "http://127.0.0.1:28888"
local active = false

local toolbar = plugin:CreateToolbar("Gemini MCP")
local toggleBtn = toolbar:CreateButton(
	"Connect MCP",
	"Toggle the local MCP server listener (v2.0)",
	"rbxassetid://4458901886"
)

local SAFE_SEARCH_ROOTS = {
	"Workspace",
	"ServerScriptService",
	"ServerStorage",
	"ReplicatedStorage",
	"ReplicatedFirst",
	"StarterGui",
	"StarterPack",
	"StarterPlayer",
}

local READ_ONLY_ACTIONS = {
	read_script = true,
	search_scripts = true,
	get_selection = true,
	read_output_logs = true,
	inspect_tree = true,
	focus_camera = true,
}

local function resolvePath(pathStr)
	if not pathStr or pathStr == "" or pathStr == "game" then
		return game
	end
	if pathStr == "workspace" or pathStr == "Workspace" then
		return workspace
	end
	local current = game
	local parts = string.split(pathStr, ".")
	for i, part in ipairs(parts) do
		if i == 1 and part == "game" then
			current = game
		elseif i == 1 and part == "workspace" then
			current = workspace
		else
			local ok, child = pcall(function()
				return current == game and game:GetService(part) or current:FindFirstChild(part)
			end)
			if not ok or not child then
				return nil
			end
			current = child
		end
	end
	return current
end

local function formatAssetId(val)
	local s = tostring(val)
	if string.find(s, "://") then
		return s
	end
	return "rbxassetid://" .. s
end

local function applySmartProperty(inst, key, val)
	local okCurrent, currentVal = pcall(function()
		return inst[key]
	end)
	local converted = val

	if okCurrent then
		local t = typeof(currentVal)
		if t == "Color3" and type(val) == "table" then
			converted = Color3.fromRGB(val[1] or 255, val[2] or 255, val[3] or 255)
		elseif t == "Vector3" and type(val) == "table" then
			converted = Vector3.new(val[1] or 0, val[2] or 0, val[3] or 0)
		elseif t == "Vector2" and type(val) == "table" then
			converted = Vector2.new(val[1] or 0, val[2] or 0)
		elseif t == "UDim2" and type(val) == "table" then
			converted = UDim2.new(val[1] or 0, val[2] or 0, val[3] or 0, val[4] or 0)
		elseif t == "UDim" and type(val) == "table" then
			converted = UDim.new(val[1] or 0, val[2] or 0)
		elseif t == "CFrame" and type(val) == "table" then
			converted = CFrame.new(val[1] or 0, val[2] or 0, val[3] or 0)
				* CFrame.Angles(math.rad(val[4] or 0), math.rad(val[5] or 0), math.rad(val[6] or 0))
		elseif t == "EnumItem" and type(val) == "string" then
			local enumVal = currentVal.EnumType[val]
			assert(enumVal, "Invalid Enum value for " .. key .. ": " .. val)
			converted = enumVal
		elseif t == "BrickColor" and type(val) == "string" then
			converted = BrickColor.new(val)
		elseif t == "NumberRange" then
			if type(val) == "number" then
				converted = NumberRange.new(val)
			elseif type(val) == "table" then
				converted = NumberRange.new(val[1] or 0, val[2] or val[1] or 0)
			end
		elseif t == "NumberSequence" then
			if type(val) == "number" then
				converted = NumberSequence.new(val)
			elseif type(val) == "table" then
				converted = NumberSequence.new(val[1] or 0, val[2] or val[1] or 0)
			end
		elseif t == "ColorSequence" and type(val) == "table" then
			if type(val[1]) == "table" then
				local c1 = Color3.fromRGB(val[1][1] or 255, val[1][2] or 255, val[1][3] or 255)
				local c2 = val[2] and Color3.fromRGB(val[2][1] or 255, val[2][2] or 255, val[2][3] or 255) or c1
				converted = ColorSequence.new(c1, c2)
			else
				converted = ColorSequence.new(Color3.fromRGB(val[1] or 255, val[2] or 255, val[3] or 255))
			end
		end
	end

	if (key == "SoundId" or key == "Texture" or key == "TextureID" or key == "Image")
		and (type(converted) == "string" or type(converted) == "number")
		and tostring(converted) ~= "" then
		converted = formatAssetId(converted)
	end

	inst[key] = converted
end

local function inspectNode(inst, depth)
	local node = { Name = inst.Name, ClassName = inst.ClassName }
	if depth > 0 then
		local children = {}
		for _, child in ipairs(inst:GetChildren()) do
			table.insert(children, inspectNode(child, depth - 1))
		end
		node.Children = children
	end
	return node
end

local function buildUiRecursive(spec, parent)
	local cls = spec.className or "Frame"
	local inst = Instance.new(cls)
	if spec.name then
		inst.Name = spec.name
	end
	if spec.size and inst:IsA("GuiObject") then
		applySmartProperty(inst, "Size", spec.size)
	end
	if spec.position and inst:IsA("GuiObject") then
		applySmartProperty(inst, "Position", spec.position)
	end
	if spec.anchorPoint and inst:IsA("GuiObject") then
		applySmartProperty(inst, "AnchorPoint", spec.anchorPoint)
	end
	if type(spec.properties) == "table" then
		for k, v in pairs(spec.properties) do
			applySmartProperty(inst, k, v)
		end
	end
	inst.Parent = parent
	if type(spec.children) == "table" then
		for _, childSpec in ipairs(spec.children) do
			buildUiRecursive(childSpec, inst)
		end
	end
	return inst
end

local function handleCommand(cmd)
	local action = cmd.action
	local p = cmd.payload or {}
	local recording = nil
	if not READ_ONLY_ACTIONS[action] then
		recording = ChangeHistoryService:TryBeginRecording("GeminiMCP_" .. tostring(action))
	end

	local ok, result = pcall(function()
		if action == "upsert_script" then
			local parent = resolvePath(p.parentPath)
			assert(parent, "Parent path not found: " .. tostring(p.parentPath))
			local validTypes = { Script = true, LocalScript = true, ModuleScript = true }
			assert(validTypes[p.scriptType], "Invalid script type: " .. tostring(p.scriptType))

			local target = parent:FindFirstChild(p.name)
			if target and target.ClassName ~= p.scriptType then
				target:Destroy()
				target = nil
			end
			if not target then
				target = Instance.new(p.scriptType)
				target.Name = p.name
				target.Parent = parent
			end
			if p.scriptType == "Script" and p.runContext and Enum.RunContext[p.runContext] then
				target.RunContext = Enum.RunContext[p.runContext]
			end
			target.Source = p.source or ""
			return "Script saved at " .. target:GetFullName()

		elseif action == "read_script" then
			local target = resolvePath(p.path)
			assert(target and target:IsA("LuaSourceContainer"), "Script not found at: " .. tostring(p.path))
			return {
				fullName = target:GetFullName(),
				className = target.ClassName,
				source = target.Source,
			}

		elseif action == "search_scripts" then
			local query = tostring(p.query or "")
			assert(#query > 0, "Search query cannot be empty")
			local searchTerm = p.caseSensitive and query or string.lower(query)
			local maxResults = p.maxResults or 50
			local matches = {}

			local roots = {}
			if p.rootPath and p.rootPath ~= "game" then
				local r = resolvePath(p.rootPath)
				assert(r, "Root path not found: " .. tostring(p.rootPath))
				table.insert(roots, r)
			else
				for _, svcName in ipairs(SAFE_SEARCH_ROOTS) do
					local okSvc, svc = pcall(function()
						return game:GetService(svcName)
					end)
					if okSvc and svc then
						table.insert(roots, svc)
					end
				end
			end

			for _, root in ipairs(roots) do
				local okDesc, descendants = pcall(function()
					return root:GetDescendants()
				end)
				if okDesc then
					for _, inst in ipairs(descendants) do
						if inst:IsA("LuaSourceContainer") then
							local lines = string.split(inst.Source, "\n")
							for lineNum, lineText in ipairs(lines) do
								local hay = p.caseSensitive and lineText or string.lower(lineText)
								if string.find(hay, searchTerm, 1, true) then
									table.insert(matches, {
										script = inst:GetFullName(),
										className = inst.ClassName,
										line = lineNum,
										text = string.sub(lineText, 1, 200),
									})
									if #matches >= maxResults then
										return matches
									end
								end
							end
						end
					end
				end
			end
			return matches

		elseif action == "get_selection" then
			local items = {}
			for _, inst in ipairs(Selection:Get()) do
				local info = {
					Name = inst.Name,
					ClassName = inst.ClassName,
					FullName = inst:GetFullName(),
				}
				if inst:IsA("BasePart") then
					info.Position = { inst.Position.X, inst.Position.Y, inst.Position.Z }
					info.Size = { inst.Size.X, inst.Size.Y, inst.Size.Z }
				elseif inst:IsA("Model") then
					local piv = inst:GetPivot().Position
					info.Position = { piv.X, piv.Y, piv.Z }
				end
				table.insert(items, info)
			end
			return items

		elseif action == "read_output_logs" then
			local history = LogService:GetLogHistory()
			local level = p.level or "errors"
			local limit = p.limit or 30
			local filtered = {}

			for _, entry in ipairs(history) do
				local keep = false
				if level == "all" then
					keep = true
				elseif level == "errors" and entry.messageType == Enum.MessageType.MessageError then
					keep = true
				elseif level == "warnings" and (
					entry.messageType == Enum.MessageType.MessageWarning
					or entry.messageType == Enum.MessageType.MessageError
				) then
					keep = true
				end
				if keep then
					table.insert(filtered, {
						type = tostring(entry.messageType.Name),
						message = entry.message,
						timestamp = entry.timestamp,
					})
				end
			end

			local startIdx = math.max(1, #filtered - limit + 1)
			local sliced = {}
			for i = startIdx, #filtered do
				table.insert(sliced, filtered[i])
			end
			return sliced

		elseif action == "modify_properties" then
			local target = resolvePath(p.path)
			assert(target, "Instance not found: " .. tostring(p.path))
			local updated = {}
			for k, v in pairs(p.properties or {}) do
				applySmartProperty(target, k, v)
				table.insert(updated, k)
			end
			for k, v in pairs(p.attributes or {}) do
				target:SetAttribute(k, v)
			end
			for _, tag in ipairs(p.addTags or {}) do
				CollectionService:AddTag(target, tag)
			end
			for _, tag in ipairs(p.removeTags or {}) do
				CollectionService:RemoveTag(target, tag)
			end
			return "Updated " .. target:GetFullName() .. " (" .. #updated .. " properties)"

		elseif action == "set_skybox" then
			for _, child in ipairs(Lighting:GetChildren()) do
				if child:IsA("Sky") then
					child:Destroy()
				end
			end
			local sky = Instance.new("Sky")
			sky.Name = "MCPSkybox"
			sky.SkyboxBk = formatAssetId(p.SkyboxBk)
			sky.SkyboxDn = formatAssetId(p.SkyboxDn)
			sky.SkyboxFt = formatAssetId(p.SkyboxFt)
			sky.SkyboxLf = formatAssetId(p.SkyboxLf)
			sky.SkyboxRt = formatAssetId(p.SkyboxRt)
			sky.SkyboxUp = formatAssetId(p.SkyboxUp)
			sky.StarCount = p.StarCount or 3000
			sky.CelestialBodiesShown = (p.CelestialBodiesShown ~= false)
			sky.Parent = Lighting
			return "Skybox applied in Lighting"

		elseif action == "configure_atmosphere" then
			if type(p.lighting) == "table" then
				for k, v in pairs(p.lighting) do
					applySmartProperty(Lighting, k, v)
				end
			end
			local effectClasses = {
				"Atmosphere",
				"BloomEffect",
				"SunRaysEffect",
				"ColorCorrectionEffect",
				"DepthOfFieldEffect",
			}
			for _, cls in ipairs(effectClasses) do
				if type(p[cls]) == "table" then
					local inst = Lighting:FindFirstChildOfClass(cls)
					if not inst then
						inst = Instance.new(cls)
						inst.Name = "MCP_" .. cls
						inst.Parent = Lighting
					end
					for k, v in pairs(p[cls]) do
						applySmartProperty(inst, k, v)
					end
				end
			end
			return "Lighting and atmosphere updated"

		elseif action == "build_model" then
			local parent = resolvePath(p.parentPath or "game.Workspace") or workspace
			local model = Instance.new("Model")
			model.Name = p.name or "MCPModel"

			for i, spec in ipairs(p.parts or {}) do
				local cls = spec.className or "Part"
				local part = Instance.new(cls)
				part.Name = spec.name or ("Part_" .. i)

				if part:IsA("Part") and spec.shape and Enum.PartType[spec.shape] then
					part.Shape = Enum.PartType[spec.shape]
				end
				if part:IsA("BasePart") then
					local sz = spec.size or { 4, 1, 2 }
					local pos = spec.position or { 0, 5, 0 }
					local rot = spec.rotation or { 0, 0, 0 }
					part.Size = Vector3.new(sz[1], sz[2], sz[3])
					part.CFrame = CFrame.new(pos[1], pos[2], pos[3])
						* CFrame.Angles(math.rad(rot[1]), math.rad(rot[2]), math.rad(rot[3]))
					if spec.color then
						part.Color = Color3.fromRGB(spec.color[1], spec.color[2], spec.color[3])
					end
					if spec.material and Enum.Material[spec.material] then
						part.Material = Enum.Material[spec.material]
					end
					part.Transparency = spec.transparency or 0
					part.Anchored = (spec.anchored ~= false)
					part.CanCollide = (spec.canCollide ~= false)
				end
				if part:IsA("MeshPart") and spec.textureId then
					part.TextureID = formatAssetId(spec.textureId)
				end
				part.Parent = model
				if i == 1 and part:IsA("BasePart") then
					model.PrimaryPart = part
				end
			end

			model.Parent = parent
			return "Model created: " .. model:GetFullName() .. " (" .. #(p.parts or {}) .. " parts)"

		elseif action == "csg_operation" then
			local mainPart = resolvePath(p.mainPartPath)
			assert(mainPart and mainPart:IsA("BasePart"), "Invalid main part: " .. tostring(p.mainPartPath))
			local others = {}
			for _, otherPath in ipairs(p.otherPartPaths or {}) do
				local op = resolvePath(otherPath)
				assert(op and op:IsA("BasePart"), "Invalid secondary part: " .. tostring(otherPath))
				table.insert(others, op)
			end
			assert(#others > 0, "At least one secondary part is required")

			local resultPart
			if p.operation == "Subtract" then
				resultPart = mainPart:SubtractAsync(others)
			else
				resultPart = mainPart:UnionAsync(others)
			end
			resultPart.Name = p.name or (mainPart.Name .. "_" .. tostring(p.operation))
			resultPart.Parent = mainPart.Parent

			if p.destroyOriginals ~= false then
				mainPart:Destroy()
				for _, op in ipairs(others) do
					op:Destroy()
				end
			end
			return "CSG operation (" .. tostring(p.operation) .. ") completed: " .. resultPart:GetFullName()

		elseif action == "insert_asset" then
			local parent = resolvePath(p.parentPath or "game.Workspace") or workspace
			local objects = game:GetObjects(formatAssetId(p.assetId))
			assert(objects and #objects > 0, "Failed to load asset: " .. tostring(p.assetId))
			local names = {}
			for i, obj in ipairs(objects) do
				if p.name then
					obj.Name = (#objects == 1) and p.name or (p.name .. "_" .. i)
				end
				obj.Parent = parent
				if p.position and (obj:IsA("Model") or obj:IsA("BasePart")) then
					obj:PivotTo(CFrame.new(p.position[1] or 0, p.position[2] or 5, p.position[3] or 0))
				end
				table.insert(names, obj:GetFullName())
			end
			return "Asset inserted: " .. table.concat(names, ", ")

		elseif action == "edit_terrain" then
			local terrain = workspace.Terrain
			if p.clearAll then
				terrain:Clear()
				return "All terrain cleared"
			end
			local matName = (p.shape == "Clear") and "Air" or (p.material or "Grass")
			local mat = Enum.Material[matName]
			assert(mat, "Invalid terrain material: " .. tostring(matName))

			local pos = p.position or { 0, 0, 0 }
			local sz = p.size or { 20, 10, 20 }
			local rot = p.rotation or { 0, 0, 0 }
			local cf = CFrame.new(pos[1], pos[2], pos[3])
				* CFrame.Angles(math.rad(rot[1]), math.rad(rot[2]), math.rad(rot[3]))

			if p.shape == "Ball" then
				terrain:FillBall(Vector3.new(pos[1], pos[2], pos[3]), p.radius or 12, mat)
			elseif p.shape == "Cylinder" then
				terrain:FillCylinder(cf, p.height or 10, p.radius or 12, mat)
			elseif p.shape == "Wedge" then
				terrain:FillWedge(cf, Vector3.new(sz[1], sz[2], sz[3]), mat)
			else
				terrain:FillBlock(cf, Vector3.new(sz[1], sz[2], sz[3]), mat)
			end
			return "Terrain updated (" .. tostring(p.shape) .. ", " .. matName .. ")"

		elseif action == "clone_pattern" then
			local src = resolvePath(p.sourcePath)
			assert(src and (src:IsA("Model") or src:IsA("BasePart")), "Invalid source instance to clone: " .. tostring(p.sourcePath))
			local parent = p.parentPath and resolvePath(p.parentPath) or src.Parent
			local count = math.max(1, math.floor(p.count or 5))
			local basePos = p.origin and Vector3.new(p.origin[1], p.origin[2], p.origin[3]) or src:GetPivot().Position
			local sp = p.spacing or { 10, 0, 10 }
			local cols = math.max(1, math.floor(p.columns or math.ceil(math.sqrt(count))))
			local radius = p.radius or 20
			local area = p.areaSize or { 60, 60 }

			for i = 1, count do
				local clone = src:Clone()
				clone.Name = src.Name .. "_" .. i
				local offset = Vector3.zero

				if p.pattern == "line" then
					offset = Vector3.new((sp[1] or 10) * i, (sp[2] or 0) * i, (sp[3] or 0) * i)
				elseif p.pattern == "grid" then
					local row = math.floor((i - 1) / cols)
					local col = (i - 1) % cols
					offset = Vector3.new(col * (sp[1] or 10), 0, row * (sp[3] or sp[1] or 10))
				elseif p.pattern == "circle" then
					local angle = (2 * math.pi / count) * (i - 1)
					offset = Vector3.new(math.cos(angle) * radius, 0, math.sin(angle) * radius)
				elseif p.pattern == "random" then
					offset = Vector3.new((math.random() - 0.5) * (area[1] or 60), 0, (math.random() - 0.5) * (area[2] or 60))
				end

				if type(p.scaleRange) == "table" and #p.scaleRange >= 2 then
					local s = p.scaleRange[1] + math.random() * (p.scaleRange[2] - p.scaleRange[1])
					if clone:IsA("Model") then
						clone:ScaleTo(clone:GetScale() * s)
					elseif clone:IsA("BasePart") then
						clone.Size = clone.Size * s
					end
				end

				local rotY = p.randomRotation and math.rad(math.random(0, 360)) or 0
				clone:PivotTo(CFrame.new(basePos + offset) * CFrame.Angles(0, rotY, 0))
				clone.Parent = parent
			end
			return "Cloned " .. count .. " copies of " .. src.Name .. " in " .. tostring(p.pattern) .. " pattern"

		elseif action == "build_ui" then
			local parent = resolvePath(p.parentPath or "game.StarterGui") or game:GetService("StarterGui")
			assert(type(p.tree) == "table", "ui_tree_json must be a valid JSON object")
			local rootUi = buildUiRecursive(p.tree, parent)
			return "UI created at " .. rootUi:GetFullName()

		elseif action == "add_effect_or_prompt" then
			local parent = resolvePath(p.parentPath)
			assert(parent, "Parent path not found: " .. tostring(p.parentPath))
			local name = p.name or ("MCP_" .. tostring(p.className))
			local target = parent:FindFirstChild(name)
			if not target or target.ClassName ~= p.className then
				if target then
					target:Destroy()
				end
				target = Instance.new(p.className)
				target.Name = name
				target.Parent = parent
			end
			for k, v in pairs(p.properties or {}) do
				applySmartProperty(target, k, v)
			end
			return p.className .. " configured at " .. target:GetFullName()

		elseif action == "focus_camera" then
			local target = resolvePath(p.targetPath)
			assert(target, "Target not found: " .. tostring(p.targetPath))
			local center, dist
			if target:IsA("Model") then
				local cf, sz = target:GetBoundingBox()
				center = cf.Position
				dist = p.distance or math.max(sz.Magnitude * 0.85, 14)
			elseif target:IsA("BasePart") then
				center = target.Position
				dist = p.distance or math.max(target.Size.Magnitude * 0.85, 14)
			else
				error("Camera can only focus on a Model or BasePart")
			end
			local cam = workspace.CurrentCamera
			local camPos = center + Vector3.new(dist, dist * 0.65, dist)
			cam.CFrame = CFrame.lookAt(camPos, center)
			cam.Focus = CFrame.new(center)
			return "Camera focused on " .. target:GetFullName()

		elseif action == "inspect_tree" then
			local target = resolvePath(p.path or "game")
			assert(target, "Path not found: " .. tostring(p.path))
			return inspectNode(target, p.depth or 2)

		elseif action == "run_luau" then
			local fn, compileErr = loadstring(p.code or "")
			assert(fn, "Luau compile error: " .. tostring(compileErr))
			local res = fn()
			return tostring(res or "Luau code executed successfully")
		else
			error("Unknown action: " .. tostring(action))
		end
	end)

	if recording then
		ChangeHistoryService:FinishRecording(
			recording,
			ok and Enum.FinishRecordingOperation.Commit or Enum.FinishRecordingOperation.Cancel
		)
	end

	pcall(function()
		HttpService:RequestAsync({
			Url = BASE_URL .. "/result",
			Method = "POST",
			Headers = { ["Content-Type"] = "application/json" },
			Body = HttpService:JSONEncode({ id = cmd.id, ok = ok, data = result }),
		})
	end)
end

local function pollLoop()
	while active do
		local ok, resp = pcall(function()
			return HttpService:RequestAsync({
				Url = BASE_URL .. "/poll",
				Method = "GET",
			})
		end)
		if ok and resp.StatusCode == 200 and resp.Body and #resp.Body > 2 then
			local decodedOk, cmd = pcall(function()
				return HttpService:JSONDecode(resp.Body)
			end)
			if decodedOk and cmd and cmd.id then
				handleCommand(cmd)
			end
		else
			task.wait(0.5)
		end
	end
end

toggleBtn.Click:Connect(function()
	active = not active
	toggleBtn:SetActive(active)
	if active then
		print("[Gemini MCP v2.0] Listening on " .. BASE_URL)
		task.spawn(pollLoop)
	else
		print("[Gemini MCP v2.0] Disconnected")
	end
end)