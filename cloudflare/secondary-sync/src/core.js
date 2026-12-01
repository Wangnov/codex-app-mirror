const DEFAULT_PART_SIZE_BYTES = 32 * 1024 * 1024;
const DEFAULT_SINGLE_PUT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_S3_MAX_ATTEMPTS = 5;
const DEFAULT_S3_COPY_MAX_ATTEMPTS = 3;
const DEFAULT_S3_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_S3_RETRY_MAX_DELAY_MS = 10000;
const DEFAULT_S3_REQUEST_TIMEOUT_MS = 180000;
const DEFAULT_S3_COPY_TIMEOUT_MS = 270000;
const DEFAULT_CACHE_CONTROL = "public, max-age=600, s-maxage=86400";
const SHORT_CACHE_CONTROL = "public, max-age=600";
const DEFAULT_STAGE_PREFIX = "staging/secondary-sync";
const ACTIVE_SYNC_LEASE_KEY = "_sync/active-sync.json";
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;
const ALIAS_ROLLBACK_SUFFIX = ".rollback";
const DEFAULT_PRUNE_GRACE_DAYS = 1;
const DEFAULT_STAGE_GRACE_HOURS = 2;

export class NonRetryableMirrorError extends Error {
  constructor(message) {
    super(message);
    this.name = "NonRetryableMirrorError";
  }
}

export class SupersededMirrorError extends NonRetryableMirrorError {
  constructor(message = "Sync superseded by a newer release.") {
    const text = String(message);
    super(text.startsWith("[SUPERSEDED]") ? text : `[SUPERSEDED] ${text}`);
    this.name = "SupersededMirrorError";
  }
}

export async function handleApiRequest(request, env) {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({ ok: true, service: "codex-app-mirror-secondary-sync" });
  }

  assertAuthorized(request, env);

  if (request.method === "POST" && url.pathname === "/sync/start") {
    const body = await readJsonBody(request);
    const result = await startSync(env, body);
    return jsonResponse(result, { status: result.ok ? 202 : 409 });
  }

  if (request.method === "POST" && url.pathname === "/sync/reconcile") {
    const body = await readJsonBody(request);
    const result = await reconcileSync(env, body);
    return jsonResponse(result, { status: result.ok ? 200 : 409 });
  }

  if (request.method === "GET" && url.pathname === "/sync/status") {
    const id = url.searchParams.get("id");
    if (!id) {
      return jsonResponse({ ok: false, error: "Missing id query parameter." }, { status: 400 });
    }
    const result = await workflowStatus(env, id);
    return jsonResponse(result, { status: result.ok ? 200 : 404 });
  }

  if (request.method === "GET" && url.pathname === "/sync/plan") {
    const source = await discoverSourceManifest(env, url.searchParams.get("releaseTag") || "");
    const plan = buildObjectPlan(source.manifest, source.releaseTag, {
      secondaryPrefix: env.SECONDARY_S3_PREFIX || "",
      manifestSize: source.manifestSize,
    });
    return jsonResponse({
      ok: true,
      releaseTag: source.releaseTag,
      items: plan.items.map((item) => ({
        id: item.id,
        sourceKey: item.sourceKey,
        stageRelativeKey: item.stageRelativeKey,
        aliases: item.aliasKeys,
        role: item.role,
      })),
      staleAliases: plan.staleAliasKeys,
    });
  }

  return jsonResponse({ ok: false, error: "Not found" }, { status: 404 });
}

export async function startSync(env, params = {}) {
  assertWorkflowBinding(env);
  const source = await discoverSourceManifest(env, params.releaseTag || "");
  const force = Boolean(params.force);
  const instanceId =
    params.instanceId ||
    workflowInstanceId(source.releaseTag, params.idSalt || source.manifestSha256 || "");

  const payload = {
    releaseTag: source.releaseTag,
    expectedManifestSha256: source.manifestSha256,
    force,
    requestedAt: new Date().toISOString(),
  };

  try {
    const instance = await env.SECONDARY_MIRROR_WORKFLOW.create({
      id: instanceId,
      params: payload,
      retention: {
        successRetention: env.WORKFLOW_SUCCESS_RETENTION || "1 day",
        errorRetention: env.WORKFLOW_ERROR_RETENTION || "7 days",
      },
    });
    const status = await instance.status();
    return {
      ok: true,
      id: instance.id,
      state: normalizeWorkflowState(status),
      status,
      releaseTag: source.releaseTag,
      created: true,
    };
  } catch (error) {
    const existing = await getWorkflowIfExists(env, instanceId);
    if (!existing) {
      throw error;
    }

    const status = await existing.status();
    const state = normalizeWorkflowState(status);
    if (force || shouldRestartState(state)) {
      await existing.restart();
      const restartedStatus = await existing.status();
      return {
        ok: true,
        id: existing.id,
        state: normalizeWorkflowState(restartedStatus),
        status: restartedStatus,
        releaseTag: source.releaseTag,
        created: false,
        restarted: true,
      };
    }

    return {
      ok: true,
      id: existing.id,
      state,
      status,
      releaseTag: source.releaseTag,
      created: false,
      restarted: false,
      reused: true,
    };
  }
}

export async function reconcileSync(env, params = {}) {
  assertWorkflowBinding(env);
  const force = Boolean(params.force);
  const source = await discoverSourceManifest(env, params.releaseTag || "");
  const s3 = createS3Client(env);
  const manifestAliasKey = withSecondaryPrefix("latest/manifest", env.SECONDARY_S3_PREFIX || "");
  let secondaryManifest = null;
  try {
    secondaryManifest = await s3.getObjectText(manifestAliasKey);
  } catch (error) {
    if (!String(error.message || "").includes("HTTP 404")) {
      console.error(
        JSON.stringify({
          event: "secondary_manifest_read_failed",
          error: error.message,
        }),
      );
      if (!force) {
        throw error;
      }
    }
  }

  if (secondaryManifest === source.manifestText && !force) {
    return {
      ok: true,
      skipped: true,
      reason: "secondary manifest already matches R2 latest/manifest",
      releaseTag: source.releaseTag,
    };
  }

  const canonicalId = workflowInstanceId(source.releaseTag, source.manifestSha256 || "");
  const existing = await getWorkflowIfExists(env, canonicalId);
  if (!existing) {
    try {
      return await startSync(env, {
        releaseTag: source.releaseTag,
        force,
        instanceId: canonicalId,
      });
    } catch {
      return startSync(env, {
        releaseTag: source.releaseTag,
        force,
        idSalt: `${source.manifestSha256}-${Date.now()}`,
      });
    }
  }

  const status = await existing.status();
  const state = normalizeWorkflowState(status);
  if (isActiveWorkflowState(state)) {
    return {
      ok: true,
      id: existing.id,
      state,
      status,
      releaseTag: source.releaseTag,
      created: false,
      restarted: false,
      reused: true,
    };
  }

  if (force) {
    return startSync(env, {
      releaseTag: source.releaseTag,
      force: true,
      idSalt: `${source.manifestSha256}-force-${Date.now()}`,
    });
  }

  try {
    await existing.restart();
    const restartedStatus = await existing.status();
    return {
      ok: true,
      id: existing.id,
      state: normalizeWorkflowState(restartedStatus),
      status: restartedStatus,
      releaseTag: source.releaseTag,
      created: false,
      restarted: true,
    };
  } catch {
    return startSync(env, {
      releaseTag: source.releaseTag,
      force: false,
      idSalt: `${source.manifestSha256}-${Date.now()}`,
    });
  }
}

export async function workflowStatus(env, id) {
  assertWorkflowBinding(env);
  const instance = await getWorkflowIfExists(env, id);
  if (!instance) {
    return { ok: false, error: `Workflow instance not found: ${id}` };
  }
  const status = await instance.status();
  return {
    ok: true,
    id: instance.id,
    state: normalizeWorkflowState(status),
    terminal: isTerminalWorkflowState(normalizeWorkflowState(status)),
    status,
  };
}

export async function discoverSourceManifest(
  env,
  releaseTagOverride = "",
  expectedManifestSha256 = "",
) {
  assertR2Binding(env);
  const manifestObject = await env.GLOBAL_R2.get("latest/manifest");
  if (!manifestObject) {
    throw new NonRetryableMirrorError("R2 latest/manifest is missing.");
  }
  const { manifestBytes, manifestText } = await readManifestBytesAndText(manifestObject);
  const manifestSha256 = await sha256Hex(manifestBytes);
  if (expectedManifestSha256 && manifestSha256 !== expectedManifestSha256) {
    throw new SupersededMirrorError(
      `Queued sync manifest ${expectedManifestSha256} was superseded by ${manifestSha256}.`,
    );
  }
  const manifest = JSON.parse(manifestText);
  const releaseTag = releaseTagOverride || deriveReleaseTag(manifest);
  if (!releaseTag) {
    throw new NonRetryableMirrorError("Could not derive release tag from manifest.");
  }
  return {
    releaseTag,
    manifest,
    manifestText,
    manifestSha256,
    manifestSize: manifestBytes.byteLength,
    manifestEtag: manifestObject.etag || "",
  };
}

export function buildObjectPlan(manifest, releaseTag, options = {}) {
  const secondaryPrefix = options.secondaryPrefix || "";
  const windows = manifest?.sources?.windows || {};
  const macos = manifest?.sources?.macos || {};
  const items = [];
  const staleAliasKeys = [];

  addItem(items, {
    id: "win-x64",
    sourceKey: "latest/win-x64",
    stageRelativeKey: "win-x64",
    aliasKeys: [
      withSecondaryPrefix("latest/win-x64", secondaryPrefix),
      withSecondaryPrefix("latest/win", secondaryPrefix),
    ],
    filename: "Codex-Windows-x64.msix",
    contentType: "application/vnd.ms-appx",
    role: "installer",
    required: true,
    manifestSize: optionalPositiveInt(
      windows.architectures?.x64?.contentLength ?? windows.contentLength,
    ),
  });

  if (windows.architectures?.arm64?.downloadable === true) {
    addItem(items, {
      id: "win-arm64",
      sourceKey: "latest/win-arm64",
      stageRelativeKey: "win-arm64",
      aliasKeys: [withSecondaryPrefix("latest/win-arm64", secondaryPrefix)],
      filename: "Codex-Windows-arm64.msix",
      contentType: "application/vnd.ms-appx",
      role: "installer",
      required: true,
      manifestSize: optionalPositiveInt(windows.architectures?.arm64?.contentLength),
    });
  } else {
    staleAliasKeys.push(withSecondaryPrefix("latest/win-arm64", secondaryPrefix));
  }

  addItem(items, {
    id: "mac-arm64",
    sourceKey: "latest/mac-arm64",
    stageRelativeKey: "mac-arm64",
    aliasKeys: [withSecondaryPrefix("latest/mac-arm64", secondaryPrefix)],
    filename: "Codex-mac-arm64.dmg",
    contentType: "application/x-apple-diskimage",
    role: "installer",
    required: true,
    manifestSize: optionalPositiveInt(macos.arm64?.contentLength),
  });

  addItem(items, {
    id: "mac-intel",
    sourceKey: "latest/mac-intel",
    stageRelativeKey: "mac-intel",
    aliasKeys: [withSecondaryPrefix("latest/mac-intel", secondaryPrefix)],
    filename: "Codex-mac-x64.dmg",
    contentType: "application/x-apple-diskimage",
    role: "installer",
    required: true,
    manifestSize: optionalPositiveInt(macos.x64?.contentLength),
  });

  const armZipBasename = mirrorEnclosureBasename(
    manifest,
    macos.arm64?.appcast,
    "arm64",
  );
  const x64ZipBasename = mirrorEnclosureBasename(manifest, macos.x64?.appcast, "x64");
  if (armZipBasename) {
    const basename = armZipBasename;
    addItem(items, {
      id: "mac-arm64-zip",
      sourceKey: `latest/mac/arm64/${basename}`,
      stageRelativeKey: `mac/arm64/${basename}`,
      aliasKeys: [withSecondaryPrefix(`latest/mac/arm64/${basename}`, secondaryPrefix)],
      filename: basename,
      contentType: "application/octet-stream",
      role: "archive",
      required: true,
      manifestSize: optionalPositiveInt(macos.arm64?.appcast?.enclosureLength),
    });
  }
  if (x64ZipBasename) {
    const basename = x64ZipBasename;
    addItem(items, {
      id: "mac-x64-zip",
      sourceKey: `latest/mac/intel/${basename}`,
      stageRelativeKey: `mac/intel/${basename}`,
      aliasKeys: [withSecondaryPrefix(`latest/mac/intel/${basename}`, secondaryPrefix)],
      filename: basename,
      contentType: "application/octet-stream",
      role: "archive",
      required: true,
      manifestSize: optionalPositiveInt(macos.x64?.appcast?.enclosureLength),
    });
  }

  addDeltas(items, macos.arm64?.appcast?.deltas || [], "arm64", secondaryPrefix);
  addDeltas(items, macos.x64?.appcast?.deltas || [], "intel", secondaryPrefix);

  addItem(items, {
    id: "checksums",
    sourceKey: "latest/checksums",
    stageRelativeKey: "checksums",
    aliasKeys: [withSecondaryPrefix("latest/checksums", secondaryPrefix)],
    filename: "SHA256SUMS.txt",
    contentType: "text/plain; charset=utf-8",
    role: "checksums",
    required: true,
    manifestSize: null,
  });

  addItem(items, {
    id: "appcast-arm64",
    sourceKey: "latest/appcast.xml",
    stageRelativeKey: "appcast.xml",
    aliasKeys: [withSecondaryPrefix("latest/appcast.xml", secondaryPrefix)],
    filename: "appcast.xml",
    contentType: "application/xml",
    cacheControl: SHORT_CACHE_CONTROL,
    role: "appcast",
    required: true,
    manifestSize: null,
  });

  addItem(items, {
    id: "appcast-x64",
    sourceKey: "latest/appcast-x64.xml",
    stageRelativeKey: "appcast-x64.xml",
    aliasKeys: [withSecondaryPrefix("latest/appcast-x64.xml", secondaryPrefix)],
    filename: "appcast-x64.xml",
    contentType: "application/xml",
    cacheControl: SHORT_CACHE_CONTROL,
    role: "appcast",
    required: true,
    manifestSize: null,
  });

  addItem(items, {
    id: "manifest",
    sourceKey: "latest/manifest",
    stageRelativeKey: "manifest",
    aliasKeys: [withSecondaryPrefix("latest/manifest", secondaryPrefix)],
    filename: "release-manifest.json",
    contentType: "application/json",
    role: "manifest",
    required: true,
    manifestSize: optionalPositiveInt(options.manifestSize),
  });

  const macAliasPrefix = `${withSecondaryPrefix("latest/mac", secondaryPrefix)}/`;
  return {
    releaseTag,
    items,
    staleAliasKeys,
    keepLatestMacKeys: items
      .flatMap((item) => item.aliasKeys)
      .filter((key) => key.startsWith(macAliasPrefix)),
  };
}

export async function snapshotPlanSources(env, plan, source) {
  assertR2Binding(env);
  const snapshottedItems = [];

  for (const item of plan.items) {
    const head = await headR2Object(env, item.sourceKey);
    if (!head) {
      if (item.sourceKey === "latest/manifest") {
        throw new SupersededMirrorError("R2 latest/manifest disappeared while snapshotting plan.");
      }
      if (item.required) {
        throw new NonRetryableMirrorError(`R2 source object is missing: ${item.sourceKey}`);
      }
      snapshottedItems.push({ ...item, expectedSize: null, expectedEtag: "" });
      continue;
    }

    if (item.sourceKey === "latest/manifest") {
      if (
        (source?.manifestSize !== undefined && head.size !== source.manifestSize) ||
        (source?.manifestEtag && head.etag && head.etag !== source.manifestEtag)
      ) {
        throw new SupersededMirrorError(
          "R2 latest/manifest changed while snapshotting planned objects.",
        );
      }
    }

    if (item.manifestSize !== null && item.manifestSize !== undefined && head.size !== item.manifestSize) {
      throw new SupersededMirrorError(
        `R2 object ${item.sourceKey} size (${head.size}) mismatches manifest (${item.manifestSize}).`,
      );
    }

    const etagSuffix = fnv1a(head.etag || String(head.size));
    snapshottedItems.push({
      ...item,
      stageKey: item.stageKey ? `${item.stageKey}-${etagSuffix}` : item.stageKey,
      expectedSize: head.size,
      expectedEtag: head.etag || "",
    });
  }

  if (source?.manifestSha256) {
    await verifyR2ManifestCurrent(env, source.manifestSha256);
  }

  return {
    ...plan,
    items: snapshottedItems,
  };
}

function validateArchiveBasename(value, extension, label) {
  const basename = String(value || "");
  if (
    !basename ||
    basename.includes("/") ||
    basename.includes("\\") ||
    basename.includes("..") ||
    /[\x00-\x1f\x7f]/.test(basename) ||
    !basename.endsWith(`.${extension}`)
  ) {
    throw new NonRetryableMirrorError(`Invalid ${label} basename: ${JSON.stringify(basename)}.`);
  }
  return basename;
}

function mirrorEnclosureBasename(manifest, appcast, archiveArch) {
  const explicit = appcast?.mirrorEnclosureBasename;
  if (explicit) {
    return validateArchiveBasename(explicit, "zip", `macOS ${archiveArch} mirror enclosure`);
  }

  if (Number(manifest?.schemaVersion || 0) >= 5) {
    throw new NonRetryableMirrorError(
      `Schema-5 manifest is missing macOS ${archiveArch} mirrorEnclosureBasename.`,
    );
  }

  // Compatibility with the existing public schema-4 snapshot. New manifests
  // always carry the explicit mirror ABI basename.
  const shortVersion = appcast?.shortVersionString;
  if (!shortVersion) {
    return "";
  }
  return validateArchiveBasename(
    `Codex-darwin-${archiveArch}-${shortVersion}.zip`,
    "zip",
    `legacy macOS ${archiveArch} mirror enclosure`,
  );
}

function addDeltas(items, deltas, mirrorDir, secondaryPrefix = "") {
  for (const delta of deltas) {
    const basename = validateArchiveBasename(
      delta.basename || String(delta.url || "").split("/").pop(),
      "delta",
      `macOS ${mirrorDir} delta`,
    );
    addItem(items, {
      id: `mac-${mirrorDir}-delta-${basename}`,
      sourceKey: `latest/mac/${mirrorDir}/${basename}`,
      stageRelativeKey: `mac/${mirrorDir}/${basename}`,
      aliasKeys: [withSecondaryPrefix(`latest/mac/${mirrorDir}/${basename}`, secondaryPrefix)],
      filename: basename,
      contentType: "application/octet-stream",
      role: "delta",
      required: true,
      manifestSize: optionalPositiveInt(delta.length ?? delta.attributes?.length),
    });
  }
}

function addItem(items, item) {
  items.push({
    cacheControl: DEFAULT_CACHE_CONTROL,
    ...item,
  });
}

export async function uploadObjectToStage(env, item, options = {}) {
  assertR2Binding(env);
  const s3 = createS3Client(env);
  if (options.fence) {
    await verifySyncFence(env, s3, options.fence);
  }

  const source = await headR2Object(env, item.sourceKey);
  if (!source) {
    if (item.expectedSize !== undefined && item.expectedSize !== null) {
      throw new SupersededMirrorError(`R2 source object disappeared during sync: ${item.sourceKey}`);
    }
    if (item.required) {
      throw new NonRetryableMirrorError(`R2 source object is missing: ${item.sourceKey}`);
    }
    return { id: item.id, sourceKey: item.sourceKey, skipped: true, reason: "source missing" };
  }

  if (item.expectedSize !== undefined && item.expectedSize !== null && source.size !== item.expectedSize) {
    throw new SupersededMirrorError(
      `R2 object size changed while syncing (${item.sourceKey}: expected ${item.expectedSize}, got ${source.size}).`,
    );
  }
  if (item.expectedEtag && source.etag !== item.expectedEtag) {
    throw new SupersededMirrorError(
      `R2 object ETag changed while syncing (${item.sourceKey}: expected ${item.expectedEtag}, got ${source.etag || "missing"}).`,
    );
  }
  if (item.manifestSize !== undefined && item.manifestSize !== null && source.size !== item.manifestSize) {
    throw new SupersededMirrorError(
      `R2 object size mismatches manifest (${item.sourceKey}: expected ${item.manifestSize}, got ${source.size}).`,
    );
  }

  const expectedSize = item.expectedSize ?? source.size;
  const expectedEtag = item.expectedEtag || source.etag || "";

  const existing = await s3.headObject(item.stageKey);
  if (!options.forceUpload && existing?.contentLength === expectedSize) {
    return {
      id: item.id,
      sourceKey: item.sourceKey,
      stageKey: item.stageKey,
      size: expectedSize,
      skipped: true,
      reason: "stage object already exists with matching size",
    };
  }

  const singlePutMaxBytes = parseBytes(
    options.singlePutMaxBytes ?? env.SECONDARY_SYNC_SINGLE_PUT_MAX_BYTES,
    DEFAULT_SINGLE_PUT_MAX_BYTES,
    0,
  );
  const partSize = parseBytes(
    options.partSizeBytes ?? env.SECONDARY_SYNC_PART_SIZE_BYTES,
    DEFAULT_PART_SIZE_BYTES,
    options.minPartSizeBytes ?? 5 * 1024 * 1024,
  );

  if (expectedSize <= singlePutMaxBytes) {
    const data = await readR2ObjectFull(env, item.sourceKey, expectedSize, expectedEtag);
    await s3.putObject(item.stageKey, data, item);
  } else {
    await multipartUploadFromR2(
      env,
      s3,
      item,
      expectedSize,
      partSize,
      expectedEtag,
      options.fence || null,
    );
  }

  const verified = await s3.headObject(item.stageKey);
  if (!verified || verified.contentLength !== expectedSize) {
    throw new Error(
      `Secondary stage verification failed for ${item.stageKey}: expected ${expectedSize}, got ${verified?.contentLength ?? "missing"}.`,
    );
  }

  return {
    id: item.id,
    sourceKey: item.sourceKey,
    stageKey: item.stageKey,
    size: expectedSize,
    uploaded: true,
  };
}

export async function commitObjectToAliases(env, item, fence = null) {
  const s3 = createS3Client(env);
  if (fence) {
    await verifySyncFence(env, s3, fence);
  }
  const source = await s3.headObject(item.stageKey);
  if (!source) {
    throw new Error(`Cannot commit missing stage object: ${item.stageKey}`);
  }
  if (
    item.expectedSize !== undefined &&
    item.expectedSize !== null &&
    source.contentLength !== item.expectedSize
  ) {
    throw new Error(
      `Stage object size mismatch before commit for ${item.stageKey}: expected ${item.expectedSize}, got ${source.contentLength}.`,
    );
  }

  const aliases = [];
  for (const aliasKey of item.aliasKeys) {
    await commitOneAlias(env, s3, item.stageKey, aliasKey, source.contentLength, fence);
    aliases.push({ key: aliasKey, size: source.contentLength });
  }

  return {
    id: item.id,
    stageKey: item.stageKey,
    aliases,
    size: source.contentLength,
  };
}

// IHEP 网关的服务端 COPY 只在目标 key 不存在时成功，覆盖已存在的 key 必定返回
// InternalError/502，所以别名只能先删后拷。删除会让已发布的别名短暂消失，因此
// 先把旧对象复制成 .rollback 备份，复制或校验失败时还原，避免一次失败的发布把
// 线上别名留成 404。
async function commitOneAlias(env, s3, stageKey, aliasKey, expectedSize, fence = null) {
  if (fence) {
    await verifySyncFence(env, s3, fence);
  }
  const backupKey = `${aliasKey}${ALIAS_ROLLBACK_SUFFIX}`;
  const existing = await s3.headObject(aliasKey);

  if (existing) {
    await s3.deleteObject(backupKey);
    await s3.copyObject(aliasKey, backupKey, { expectedSize: existing.contentLength });
    if (fence) {
      try {
        await verifySyncFence(env, s3, fence);
      } catch (fenceError) {
        await bestEffortDeleteObject(s3, backupKey);
        throw fenceError;
      }
    }
    await s3.deleteObject(aliasKey);
  }

  try {
    await s3.copyObject(stageKey, aliasKey, { expectedSize });
    const verified = await s3.headObject(aliasKey);
    if (!verified || verified.contentLength !== expectedSize) {
      throw new Error(
        `Secondary alias verification failed for ${aliasKey}: expected ${expectedSize}, got ${verified?.contentLength ?? "missing"}.`,
      );
    }
  } catch (error) {
    await restoreAliasFromBackup(s3, aliasKey, backupKey);
    throw error;
  }

  await s3.deleteObject(backupKey);
}

async function bestEffortDeleteObject(s3, key) {
  try {
    await s3.deleteObject(key);
  } catch {
    // Best-effort cleanup only.
  }
}

async function restoreAliasFromBackup(s3, aliasKey, backupKey) {
  try {
    const backup = await s3.headObject(backupKey);
    if (!backup) {
      return;
    }
    const existingAlias = await s3.headObject(aliasKey);
    if (existingAlias && existingAlias.contentLength > 0) {
      await s3.deleteObject(backupKey);
      return;
    }
    await s3.deleteObject(aliasKey);
    await s3.copyObject(backupKey, aliasKey, { expectedSize: backup.contentLength });
    await s3.deleteObject(backupKey);
  } catch (restoreError) {
    // 备份留在原处，供下一次重试还原。
    console.error(
      JSON.stringify({
        event: "secondary_alias_restore_failed",
        aliasKey,
        backupKey,
        error: restoreError.message,
      }),
    );
  }
}

export async function cleanupStageObjects(env, items, explicitStagePrefix = "") {
  const s3 = createS3Client(env);
  const deleted = [];
  for (const item of items) {
    await s3.deleteObject(item.stageKey);
    deleted.push(item.stageKey);
  }
  const stagePrefix = cleanPrefix(explicitStagePrefix) || stagePrefixFromItems(items);
  if (stagePrefix) {
    for (const marker of [`${stagePrefix}/objects/`, `${stagePrefix}/`]) {
      await s3.deleteObject(marker);
      deleted.push(marker);
    }
  }
  return { deleted };
}

export async function deleteStaleAliasObjects(env, keys, fence = null) {
  const s3 = createS3Client(env);
  const deleted = [];
  for (const key of keys) {
    if (fence) {
      await verifySyncFence(env, s3, fence);
    }
    await s3.deleteObject(key);
    deleted.push(key);
  }
  return { deleted };
}

function stagePrefixFromItems(items) {
  const first = items[0]?.stageKey || "";
  const marker = "/objects/";
  const index = first.lastIndexOf(marker);
  return index === -1 ? "" : first.slice(0, index);
}

export async function pruneStaleLatestMacObjects(env, keepKeys, options = {}) {
  const s3 = createS3Client(env);
  if (options.fence) {
    await verifySyncFence(env, s3, options.fence);
  }
  const graceDays = parseNonNegativeInteger(
    options.graceDays ?? env.SECONDARY_SYNC_PRUNE_GRACE_DAYS,
    DEFAULT_PRUNE_GRACE_DAYS,
  );
  const cutoff = Date.now() - graceDays * 86400 * 1000;
  const keep = new Set(keepKeys);
  const listPrefix = `${withSecondaryPrefix("latest/mac", env.SECONDARY_S3_PREFIX || "")}/`;
  const objects = await s3.listObjects(listPrefix);
  const pruned = [];

  for (const object of objects) {
    if (!object.key || object.key.endsWith("/")) {
      continue;
    }
    if (keep.has(object.key)) {
      continue;
    }
    if (!object.lastModified || Number.isNaN(object.lastModified.getTime())) {
      continue;
    }
    if (object.lastModified.getTime() >= cutoff) {
      continue;
    }
    if (options.fence) {
      await verifySyncFence(env, s3, options.fence);
    }
    await s3.deleteObject(object.key);
    pruned.push(object.key);
  }

  return { pruned, graceDays };
}

export async function pruneAbandonedStageObjects(env, keepStagePrefix = "", options = {}) {
  const s3 = createS3Client(env);
  const baseStage = resolveStageBasePrefix(env);
  const stageRoot = `${withSecondaryPrefix(baseStage, env.SECONDARY_S3_PREFIX || "")}/`;
  const graceHours = parseNonNegativeInteger(
    options.graceHours ?? env.SECONDARY_SYNC_STAGE_GRACE_HOURS,
    DEFAULT_STAGE_GRACE_HOURS,
  );
  const cutoff = Date.now() - graceHours * 60 * 60 * 1000;
  const deleted = [];
  const aborted = [];

  for (const object of await s3.listObjects(stageRoot)) {
    if (!isAbandonedStageEntry(object.key, object.lastModified, keepStagePrefix, cutoff)) {
      continue;
    }
    await s3.deleteObject(object.key);
    deleted.push(object.key);
  }

  for (const upload of await s3.listMultipartUploads(stageRoot)) {
    if (!isAbandonedStageEntry(upload.key, upload.initiated, keepStagePrefix, cutoff)) {
      continue;
    }
    await s3.abortMultipartUpload(upload.key, upload.uploadId);
    aborted.push({ key: upload.key, uploadId: upload.uploadId });
  }

  return { deleted, aborted, graceHours };
}

function isAbandonedStageEntry(key, timestamp, keepStagePrefix, cutoff) {
  if (!key || !timestamp || Number.isNaN(timestamp.getTime())) {
    return false;
  }
  const keepPrefix = cleanPrefix(keepStagePrefix);
  if (keepPrefix && (key === keepPrefix || key.startsWith(`${keepPrefix}/`))) {
    return false;
  }
  return timestamp.getTime() < cutoff;
}

export function decoratePlanWithStage(plan, instanceId, env = {}) {
  const safeTag = safeKeySegment(plan.releaseTag);
  const safeInstance = safeKeySegment(instanceId);
  const baseStage = resolveStageBasePrefix(env);
  const stagePrefix = withSecondaryPrefix(baseStage, env.SECONDARY_S3_PREFIX || "");
  const fullStagePrefix = `${stagePrefix}/${safeTag}/${safeInstance}`;
  return {
    ...plan,
    stagePrefix: fullStagePrefix,
    items: plan.items.map((item) => ({
      ...item,
      stageKey: `${fullStagePrefix}/objects/${flatStageName(item)}`,
    })),
  };
}

function resolveStageBasePrefix(env = {}) {
  const candidate = cleanPrefix(env.SECONDARY_SYNC_STAGE_PREFIX);
  if (
    !candidate ||
    candidate === "latest" ||
    candidate.startsWith("latest/") ||
    candidate === "_sync" ||
    candidate.startsWith("_sync/")
  ) {
    return DEFAULT_STAGE_PREFIX;
  }
  return candidate;
}

function flatStageName(item) {
  const label = safeKeySegment(item.id).slice(0, 72);
  return `${label}-${fnv1a(item.stageRelativeKey)}`;
}

export function commitOrder(items) {
  return [...items].sort((left, right) => {
    const rank = roleRank(left.role) - roleRank(right.role);
    if (rank !== 0) {
      return rank;
    }
    return left.id.localeCompare(right.id);
  });
}

function roleRank(role) {
  switch (role) {
    case "installer":
      return 10;
    case "archive":
      return 20;
    case "delta":
      return 21;
    case "checksums":
      return 90;
    case "appcast":
      return 40;
    case "manifest":
      return 100;
    default:
      return 50;
  }
}

async function multipartUploadFromR2(
  env,
  s3,
  item,
  size,
  partSize,
  expectedEtag = "",
  fence = null,
) {
  const uploadId = await s3.createMultipartUpload(item.stageKey, item);
  const parts = [];
  const heartbeatIntervalMs = Math.max(1000, Math.floor(resolveLeaseTtlMs(env, fence || {}) / 3));
  let lastFenceCheckMs = Date.now();
  try {
    const totalParts = Math.ceil(size / partSize);
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      if (fence && partNumber > 1 && Date.now() - lastFenceCheckMs >= heartbeatIntervalMs) {
        await verifySyncFence(env, s3, fence);
        lastFenceCheckMs = Date.now();
      }
      const offset = (partNumber - 1) * partSize;
      const length = Math.min(partSize, size - offset);
      const data = await readR2ObjectRange(
        env,
        item.sourceKey,
        offset,
        length,
        size,
        expectedEtag,
      );
      const etag = await s3.uploadPart(item.stageKey, uploadId, partNumber, data);
      parts.push({ partNumber, etag });
    }
    await s3.completeMultipartUpload(item.stageKey, uploadId, parts);
  } catch (error) {
    try {
      await s3.abortMultipartUpload(item.stageKey, uploadId);
    } catch (abortError) {
      console.error(
        JSON.stringify({
          event: "secondary_multipart_abort_failed",
          key: item.stageKey,
          uploadId,
          error: abortError.message,
        }),
      );
    }
    throw error;
  }
}

async function headR2Object(env, key) {
  const object = await env.GLOBAL_R2.head(key);
  if (!object) {
    return null;
  }
  return { size: object.size, etag: object.etag || "" };
}

async function readR2ObjectFull(env, key, expectedSize, expectedEtag = "") {
  const object = await env.GLOBAL_R2.get(key);
  return verifyAndExtractR2Buffer(object, key, expectedSize, expectedSize, expectedEtag);
}

async function readR2ObjectRange(env, key, offset, length, expectedTotalSize, expectedEtag = "") {
  const options =
    length > 0
      ? {
          range: { offset, length },
        }
      : undefined;
  const object = await env.GLOBAL_R2.get(key, options);
  return verifyAndExtractR2Buffer(object, key, expectedTotalSize, length, expectedEtag);
}

async function verifyAndExtractR2Buffer(
  object,
  key,
  expectedTotalSize,
  expectedSliceLength,
  expectedEtag,
) {
  if (!object) {
    throw new SupersededMirrorError(`R2 object disappeared while syncing: ${key}`);
  }
  if (expectedEtag && object.etag !== expectedEtag) {
    throw new SupersededMirrorError(
      `R2 object changed while syncing (${key}: expected ETag ${expectedEtag}, got ${object.etag || "missing"}).`,
    );
  }
  if (typeof object.size === "number" && object.size !== expectedTotalSize) {
    throw new SupersededMirrorError(
      `R2 object size changed while syncing (${key}: expected ${expectedTotalSize}, got ${object.size}).`,
    );
  }
  const buffer = await object.arrayBuffer();
  if (buffer.byteLength !== expectedSliceLength) {
    throw new SupersededMirrorError(
      `R2 object byte length changed while syncing (${key}: expected ${expectedSliceLength}, got ${buffer.byteLength}).`,
    );
  }
  return buffer;
}

export function activeSyncLeaseKey(env = {}) {
  return withSecondaryPrefix(ACTIVE_SYNC_LEASE_KEY, env.SECONDARY_S3_PREFIX || "");
}

export async function acquireSyncLease(env, source, options = {}) {
  assertR2Binding(env);
  const syncId = requiredSyncId(options.syncId);
  const nowMs = options.nowMs ?? Date.now();
  const leaseTtlMs = resolveLeaseTtlMs(env, options);
  await verifyR2ManifestCurrent(env, source.manifestSha256);

  const s3 = createS3Client(env);
  const current = await readActiveSyncLease(s3, env);

  if (current.doc && current.expiresAtMs > nowMs) {
    if (current.doc.syncId === syncId) {
      await verifyR2ManifestCurrent(env, source.manifestSha256);
      const refreshed = await writeActiveSyncLease(s3, env, {
        syncId,
        releaseTag: source.releaseTag,
        manifestSha256: source.manifestSha256,
        acquiredAt: current.doc.acquiredAt,
        nowMs,
        leaseTtlMs,
      });
      return confirmAcquiredLease(s3, env, refreshed, source.manifestSha256);
    }

    if (current.doc.manifestSha256 === source.manifestSha256) {
      const holderTerminal = await isRecordedWorkflowTerminal(env, current.doc.syncId);
      if (!holderTerminal) {
        return {
          acquired: false,
          skipped: true,
          reason: `Active sync ${current.doc.syncId} already holds unexpired lease for manifest ${source.manifestSha256}.`,
          holder: current.doc,
        };
      }
    }
  }

  await verifyR2ManifestCurrent(env, source.manifestSha256);
  const written = await writeActiveSyncLease(s3, env, {
    syncId,
    releaseTag: source.releaseTag,
    manifestSha256: source.manifestSha256,
    nowMs,
    leaseTtlMs,
  });
  return confirmAcquiredLease(s3, env, written, source.manifestSha256);
}

export async function verifyBeforeCommit(env, fence) {
  const s3 = createS3Client(env);
  return verifySyncFence(env, s3, fence);
}

export async function verifySyncFence(env, s3, fence) {
  assertR2Binding(env);
  const syncId = requiredSyncId(fence?.syncId);
  const expectedManifestSha256 = String(fence?.expectedManifestSha256 || "");
  if (!expectedManifestSha256) {
    throw new NonRetryableMirrorError("Missing expectedManifestSha256 in sync fence.");
  }

  await verifyR2ManifestCurrent(env, expectedManifestSha256);

  const nowMs = fence?.nowMs ?? Date.now();
  const current = await readActiveSyncLease(s3, env);
  if (!current.doc) {
    throw new SupersededMirrorError(`Active sync lease is missing or corrupt for ${syncId}.`);
  }
  if (current.doc.syncId !== syncId) {
    throw new SupersededMirrorError(
      `Active sync lease moved from ${syncId} to ${current.doc.syncId}.`,
    );
  }
  if (current.doc.manifestSha256 !== expectedManifestSha256) {
    throw new SupersededMirrorError(
      `Active sync lease manifest changed from ${expectedManifestSha256} to ${current.doc.manifestSha256}.`,
    );
  }
  if (current.expiresAtMs <= nowMs) {
    throw new SupersededMirrorError(
      `Active sync lease expired at ${current.doc.leaseExpiresAt} for ${syncId}.`,
    );
  }

  const leaseTtlMs = resolveLeaseTtlMs(env, fence);
  if (current.expiresAtMs - nowMs <= Math.floor((leaseTtlMs * 3) / 4)) {
    await verifyR2ManifestCurrent(env, expectedManifestSha256);
    const refreshed = await writeActiveSyncLease(s3, env, {
      syncId,
      releaseTag: fence.releaseTag || current.doc.releaseTag || "",
      manifestSha256: expectedManifestSha256,
      acquiredAt: current.doc.acquiredAt,
      nowMs,
      leaseTtlMs,
    });
    const rechecked = await readActiveSyncLease(s3, env);
    if (!rechecked.doc || rechecked.doc.syncId !== syncId) {
      throw new SupersededMirrorError(
        `Active sync lease for ${syncId} was preempted during TTL refresh.`,
      );
    }
    return refreshed;
  }

  return current.doc;
}

export async function releaseSyncLease(env, options = {}) {
  const syncId = String(options?.syncId || "");
  if (!syncId) {
    return { released: false, reason: "missing syncId" };
  }
  try {
    const s3 = createS3Client(env);
    const current = await readActiveSyncLease(s3, env);
    if (!current.doc || current.doc.syncId !== syncId) {
      return { released: false, reason: "lease not owned by syncId" };
    }
    await s3.deleteObject(activeSyncLeaseKey(env));
    return { released: true };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "secondary_sync_lease_release_failed",
        syncId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return { released: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function verifyR2ManifestCurrent(env, expectedManifestSha256) {
  const manifestObject = await env.GLOBAL_R2.get("latest/manifest");
  if (!manifestObject) {
    throw new SupersededMirrorError("R2 latest/manifest disappeared during sync.");
  }
  const { manifestBytes } = await readManifestBytesAndText(manifestObject);
  const currentSha256 = await sha256Hex(manifestBytes);
  if (currentSha256 !== expectedManifestSha256) {
    throw new SupersededMirrorError(
      `R2 latest/manifest changed from ${expectedManifestSha256} to ${currentSha256}.`,
    );
  }
  return currentSha256;
}

async function readManifestBytesAndText(manifestObject) {
  if (typeof manifestObject.arrayBuffer === "function") {
    const manifestBytes = new Uint8Array(await manifestObject.arrayBuffer());
    const manifestText = new TextDecoder().decode(manifestBytes);
    return { manifestBytes, manifestText };
  }
  const manifestText = await manifestObject.text();
  return { manifestBytes: utf8(manifestText), manifestText };
}

async function readActiveSyncLease(s3, env) {
  let raw;
  try {
    raw = await s3.getObjectText(activeSyncLeaseKey(env));
  } catch (error) {
    if (isS3NotFoundError(error)) {
      return { exists: false, corrupt: false, doc: null, expiresAtMs: 0 };
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { exists: true, corrupt: true, doc: null, expiresAtMs: 0 };
  }

  const expiresAtMs = Date.parse(String(parsed?.leaseExpiresAt || ""));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.syncId !== "string" ||
    !parsed.syncId ||
    typeof parsed.manifestSha256 !== "string" ||
    !parsed.manifestSha256 ||
    Number.isNaN(expiresAtMs)
  ) {
    return { exists: true, corrupt: true, doc: null, expiresAtMs: 0 };
  }

  return { exists: true, corrupt: false, doc: parsed, expiresAtMs };
}

async function writeActiveSyncLease(
  s3,
  env,
  { syncId, releaseTag, manifestSha256, acquiredAt, nowMs, leaseTtlMs },
) {
  const leaseDoc = {
    syncId,
    releaseTag: releaseTag || "",
    manifestSha256,
    acquiredAt: acquiredAt || new Date(nowMs).toISOString(),
    leaseExpiresAt: new Date(nowMs + leaseTtlMs).toISOString(),
  };
  await s3.putObject(activeSyncLeaseKey(env), utf8(JSON.stringify(leaseDoc, null, 2)), {
    filename: "active-sync.json",
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
  });
  return leaseDoc;
}

async function confirmAcquiredLease(s3, env, written, expectedManifestSha256) {
  const confirmed = await readActiveSyncLease(s3, env);
  if (!confirmed.doc) {
    throw new Error("Active sync lease could not be read back after write.");
  }
  if (confirmed.doc.syncId !== written.syncId) {
    if (confirmed.doc.manifestSha256 === expectedManifestSha256) {
      return {
        acquired: false,
        skipped: true,
        reason: `Concurrent sync ${confirmed.doc.syncId} claimed lease for manifest ${expectedManifestSha256}.`,
        holder: confirmed.doc,
      };
    }
    throw new SupersededMirrorError(
      `Sync lease for ${written.syncId} was preempted by ${confirmed.doc.syncId}.`,
    );
  }
  return { acquired: true, skipped: false, lease: confirmed.doc };
}

async function isRecordedWorkflowTerminal(env, syncId) {
  if (!env?.SECONDARY_MIRROR_WORKFLOW || !syncId) {
    return false;
  }
  const instance = await getWorkflowIfExists(env, syncId);
  if (!instance) {
    return false;
  }
  try {
    const status = await instance.status();
    return isTerminalWorkflowState(normalizeWorkflowState(status));
  } catch {
    return false;
  }
}

function requiredSyncId(value) {
  const syncId = String(value || "").trim();
  if (!syncId) {
    throw new NonRetryableMirrorError("Missing syncId for secondary sync lease.");
  }
  return syncId;
}

function resolveLeaseTtlMs(env = {}, options = {}) {
  return parsePositiveInteger(
    options?.leaseTtlMs ?? env?.SECONDARY_SYNC_LEASE_TTL_MS,
    DEFAULT_LEASE_TTL_MS,
  );
}

function isS3NotFoundError(error) {
  return String(error?.message || "").includes("HTTP 404");
}

const DISCOVERY_STEP = {
  retries: { limit: 2, delay: "10 seconds", backoff: "linear" },
  timeout: "2 minutes",
};
const UPLOAD_STEP = {
  retries: { limit: 3, delay: "30 seconds", backoff: "exponential" },
  timeout: "30 minutes",
};
const COMMIT_STEP = {
  retries: { limit: 3, delay: "10 seconds", backoff: "linear" },
  timeout: "15 minutes",
};
const HOUSEKEEPING_STEP = {
  retries: { limit: 3, delay: "10 seconds", backoff: "linear" },
  timeout: "10 minutes",
};

export async function runSecondarySyncWorkflow(env, event, step, guard = (fn) => fn()) {
  const payload = event.payload || {};
  const syncId = event.instanceId;

  const source = await step.do("discover source manifest", DISCOVERY_STEP, () =>
    guard(() =>
      discoverSourceManifest(
        env,
        payload.releaseTag || "",
        payload.expectedManifestSha256 || "",
      ),
    ),
  );

  let plan = decoratePlanWithStage(
    buildObjectPlan(source.manifest, source.releaseTag, {
      secondaryPrefix: env.SECONDARY_S3_PREFIX || "",
      manifestSize: source.manifestSize,
    }),
    syncId,
    env,
  );

  const leaseResult = await step.do("acquire sync lease", DISCOVERY_STEP, () =>
    guard(() => acquireSyncLease(env, source, { syncId })),
  );
  if (leaseResult.skipped) {
    return {
      skipped: true,
      reason: leaseResult.reason,
      releaseTag: source.releaseTag,
      manifestSha256: source.manifestSha256,
      activeSyncId: leaseResult.holder?.syncId || "",
      completedAt: new Date().toISOString(),
    };
  }

  const fence = {
    syncId,
    releaseTag: source.releaseTag,
    expectedManifestSha256: source.manifestSha256,
  };

  try {
    plan = await step.do("snapshot source objects", DISCOVERY_STEP, () =>
      guard(() => snapshotPlanSources(env, plan, source)),
    );

    const abandonedStageResult = await step.do(
      "prune abandoned secondary staging",
      HOUSEKEEPING_STEP,
      () => guard(() => pruneAbandonedStageObjects(env, plan.stagePrefix)),
    );

    const uploadResults = [];
    for (const item of plan.items) {
      uploadResults.push(
        await step.do(workflowStepName("upload", item), UPLOAD_STEP, () =>
          guard(() =>
            uploadObjectToStage(env, item, {
              forceUpload: Boolean(payload.force),
              fence,
            }),
          ),
        ),
      );
    }

    await step.do("verify manifest and lease before commit", DISCOVERY_STEP, () =>
      guard(() => verifyBeforeCommit(env, fence)),
    );

    const commitResults = [];
    for (const item of commitOrder(plan.items)) {
      commitResults.push(
        await step.do(workflowStepName("commit", item), COMMIT_STEP, () =>
          guard(() => commitObjectToAliases(env, item, fence)),
        ),
      );
    }

    const staleAliasResult = await step.do("delete stale latest aliases", HOUSEKEEPING_STEP, () =>
      guard(() => deleteStaleAliasObjects(env, plan.staleAliasKeys, fence)),
    );

    const pruneResult = await step.do("prune stale Sparkle archives", HOUSEKEEPING_STEP, () =>
      guard(() => pruneStaleLatestMacObjects(env, plan.keepLatestMacKeys, { fence })),
    );

    const cleanupResult = await step.do("cleanup secondary staging objects", HOUSEKEEPING_STEP, () =>
      guard(() => cleanupStageObjects(env, plan.items, plan.stagePrefix)),
    );

    await step.do("release sync lease", HOUSEKEEPING_STEP, () => releaseSyncLease(env, fence));

    return {
      releaseTag: source.releaseTag,
      manifestSha256: source.manifestSha256,
      stagePrefix: plan.stagePrefix,
      abandonedStageObjectsDeleted: abandonedStageResult.deleted.length,
      abandonedMultipartUploadsAborted: abandonedStageResult.aborted.length,
      uploaded: uploadResults.length,
      committed: commitResults.reduce((count, result) => count + result.aliases.length, 0),
      staleAliasesDeleted: staleAliasResult.deleted.length,
      pruned: pruneResult.pruned.length,
      cleaned: cleanupResult.deleted.length,
      completedAt: new Date().toISOString(),
    };
  } catch (error) {
    try {
      await step.do("cleanup failed secondary staging objects", HOUSEKEEPING_STEP, () =>
        guard(() => cleanupStageObjects(env, plan.items, plan.stagePrefix)),
      );
    } catch (cleanupError) {
      console.error(
        JSON.stringify({
          event: "secondary_sync_failure_cleanup_failed",
          stagePrefix: plan.stagePrefix,
          error: cleanupError.message,
        }),
      );
    }
    await step.do("release failed sync lease", HOUSEKEEPING_STEP, () =>
      releaseSyncLease(env, fence),
    );
    throw error;
  }
}

function workflowStepName(prefix, item) {
  const name = `${prefix} ${item.id}`;
  if (name.length <= 180) {
    return name;
  }
  return `${name.slice(0, 150)}-${item.id.length}`;
}

export function createS3Client(env) {
  return new S3Client({
    endpoint: requiredEnv(env, "SECONDARY_S3_ENDPOINT"),
    bucket: requiredEnv(env, "SECONDARY_S3_BUCKET"),
    region: env.SECONDARY_S3_REGION || "auto",
    accessKeyId: requiredEnv(env, "SECONDARY_S3_ACCESS_KEY_ID"),
    secretAccessKey: requiredEnv(env, "SECONDARY_S3_SECRET_ACCESS_KEY"),
    maxAttempts: parsePositiveInteger(env.SECONDARY_S3_MAX_ATTEMPTS, DEFAULT_S3_MAX_ATTEMPTS),
    retryBaseDelayMs: parseNonNegativeInteger(
      env.SECONDARY_S3_RETRY_BASE_DELAY_MS,
      DEFAULT_S3_RETRY_BASE_DELAY_MS,
    ),
    retryMaxDelayMs: parseNonNegativeInteger(
      env.SECONDARY_S3_RETRY_MAX_DELAY_MS,
      DEFAULT_S3_RETRY_MAX_DELAY_MS,
    ),
    requestTimeoutMs: parseNonNegativeInteger(
      env.SECONDARY_S3_REQUEST_TIMEOUT_MS,
      DEFAULT_S3_REQUEST_TIMEOUT_MS,
    ),
    copyTimeoutMs: parseNonNegativeInteger(
      env.SECONDARY_S3_COPY_TIMEOUT_MS,
      DEFAULT_S3_COPY_TIMEOUT_MS,
    ),
  });
}

export class S3Client {
  constructor(options) {
    this.endpoint = options.endpoint;
    this.bucket = options.bucket;
    this.region = options.region || "auto";
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.maxAttempts = parsePositiveInteger(options.maxAttempts, DEFAULT_S3_MAX_ATTEMPTS);
    this.retryBaseDelayMs = parseNonNegativeInteger(
      options.retryBaseDelayMs,
      DEFAULT_S3_RETRY_BASE_DELAY_MS,
    );
    this.retryMaxDelayMs = parseNonNegativeInteger(
      options.retryMaxDelayMs,
      DEFAULT_S3_RETRY_MAX_DELAY_MS,
    );
    this.requestTimeoutMs = parseNonNegativeInteger(
      options.requestTimeoutMs,
      DEFAULT_S3_REQUEST_TIMEOUT_MS,
    );
    this.copyTimeoutMs = parseNonNegativeInteger(
      options.copyTimeoutMs,
      DEFAULT_S3_COPY_TIMEOUT_MS,
    );
  }

  async headObject(key) {
    const response = await this.request({ method: "HEAD", key, expectOk: false });
    if (response.status === 404) {
      return null;
    }
    if (response.status === 403) {
      const listed = await this.findObjectByKey(key);
      if (!listed) {
        return null;
      }
      return {
        key,
        contentLength: listed.size,
        etag: "",
        lastModified: listed.lastModified,
      };
    }
    await assertOk(response, "HEAD", key);
    const contentLength = Number.parseInt(response.headers.get("content-length") || "0", 10);
    if (contentLength === 0) {
      const listed = await this.findObjectByKey(key);
      if (listed && listed.size > 0) {
        return {
          key,
          contentLength: listed.size,
          etag: response.headers.get("etag") || "",
          lastModified: listed.lastModified,
        };
      }
    }
    return {
      key,
      contentLength,
      etag: response.headers.get("etag") || "",
      lastModified: parseHttpDate(response.headers.get("last-modified")),
    };
  }

  async findObjectByKey(key) {
    const objects = await this.listObjects(key);
    return objects.find((object) => object.key === key) || null;
  }

  async getObjectText(key) {
    const response = await this.request({ method: "GET", key, expectOk: false });
    if (response.status === 404) {
      throw new Error(`S3 GET ${key} failed with HTTP 404.`);
    }
    await assertOk(response, "GET", key);
    return response.text();
  }

  async putObject(key, body, metadata) {
    const response = await this.request({
      method: "PUT",
      key,
      headers: objectMetadataHeaders(metadata),
      body,
      operation: "PUT",
      targetLabel: key,
    });
    const xml = await response.text();
    assertNoXmlError(xml, "PUT", key);
    return response;
  }

  async createMultipartUpload(key, metadata) {
    const response = await this.request({
      method: "POST",
      key,
      query: [["uploads", ""]],
      headers: objectMetadataHeaders(metadata),
      operation: "POST",
      targetLabel: `${key}?uploads`,
    });
    const xml = await response.text();
    const uploadId = xmlText(xml, "UploadId");
    if (!uploadId) {
      throw new Error(`S3 create multipart response for ${key} did not include UploadId.`);
    }
    return uploadId;
  }

  async uploadPart(key, uploadId, partNumber, body) {
    const response = await this.request({
      method: "PUT",
      key,
      query: [
        ["partNumber", String(partNumber)],
        ["uploadId", uploadId],
      ],
      body,
      operation: "PUT",
      targetLabel: `${key} part ${partNumber}`,
    });
    const etag = response.headers.get("etag");
    if (!etag) {
      throw new Error(`S3 upload part response for ${key} part ${partNumber} did not include ETag.`);
    }
    return etag;
  }

  async completeMultipartUpload(key, uploadId, parts) {
    const body = completeMultipartXml(parts);
    const response = await this.request({
      method: "POST",
      key,
      query: [["uploadId", uploadId]],
      headers: {
        "content-type": "application/xml",
      },
      body,
      operation: "POST",
      targetLabel: `${key}?uploadId=${uploadId}`,
    });
    const xml = await response.text();
    assertNoXmlError(xml, "POST", `${key}?uploadId=${uploadId}`);
    return response;
  }

  async abortMultipartUpload(key, uploadId) {
    const response = await this.request({
      method: "DELETE",
      key,
      query: [["uploadId", uploadId]],
      expectOk: false,
      operation: "DELETE",
      targetLabel: `${key}?uploadId=${uploadId}`,
    });
    if (response.status === 404) {
      return response;
    }
    await assertOk(response, "DELETE", `${key}?uploadId=${uploadId}`);
    return response;
  }

  async listMultipartUploads(prefix) {
    const uploads = [];
    let keyMarker = "";
    let uploadIdMarker = "";
    do {
      const query = [
        ["uploads", ""],
        ["prefix", prefix],
      ];
      if (keyMarker) {
        query.push(["key-marker", keyMarker]);
      }
      if (uploadIdMarker) {
        query.push(["upload-id-marker", uploadIdMarker]);
      }
      const response = await this.request({
        method: "GET",
        key: "",
        query,
        operation: "LIST MULTIPART",
        targetLabel: prefix,
      });
      const xml = await response.text();
      uploads.push(...xmlMultipartUploads(xml));
      keyMarker = xmlText(xml, "NextKeyMarker");
      uploadIdMarker = xmlText(xml, "NextUploadIdMarker");
    } while (keyMarker);
    return uploads;
  }

  async copyObject(sourceKey, destinationKey, { expectedSize } = {}) {
    const attempts = Math.max(1, Math.min(this.maxAttempts, DEFAULT_S3_COPY_MAX_ATTEMPTS));
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) {
        const existingDest = await this.headObject(destinationKey);
        if (existingDest) {
          if (expectedSize !== undefined && existingDest.contentLength === expectedSize) {
            return existingDest;
          }
          await this.deleteObject(destinationKey);
        }
      }

      try {
        const response = await this.request({
          method: "PUT",
          key: destinationKey,
          headers: {
            "x-amz-copy-source": `/${encodeRfc3986(this.bucket)}/${encodeKeyPath(sourceKey)}`,
          },
          operation: "COPY",
          targetLabel: `${sourceKey} -> ${destinationKey}`,
          maxAttempts: 1,
          timeoutMs: this.copyTimeoutMs,
        });
        const xml = await response.text();
        assertNoXmlError(xml, "COPY", `${sourceKey} -> ${destinationKey}`);
        return response;
      } catch (error) {
        lastError = error;
        if (!isRetryableCopyError(error) || attempt >= attempts) {
          if (expectedSize !== undefined) {
            try {
              const existingDest = await this.headObject(destinationKey);
              if (existingDest && existingDest.contentLength === expectedSize) {
                return existingDest;
              }
            } catch {
              // Keep original COPY error if post-failure HEAD also fails.
            }
          }
          throw error;
        }
        const delayMs = computeRetryDelayMs(attempt, this.retryBaseDelayMs, this.retryMaxDelayMs);
        console.warn(
          JSON.stringify({
            event: "secondary_s3_copy_retry",
            target: `${sourceKey} -> ${destinationKey}`,
            attempt,
            maxAttempts: attempts,
            delayMs,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        await sleepMs(delayMs);
      }
    }

    throw lastError || new Error(`S3 COPY ${sourceKey} -> ${destinationKey} failed.`);
  }

  async deleteObject(key) {
    const response = await this.request({
      method: "DELETE",
      key,
      expectOk: false,
      operation: "DELETE",
      targetLabel: key,
    });
    if (response.status === 404) {
      return response;
    }
    await assertOk(response, "DELETE", key);
    return response;
  }

  async listObjects(prefix) {
    const objects = [];
    let continuationToken = "";
    do {
      const query = [
        ["list-type", "2"],
        ["prefix", prefix],
      ];
      if (continuationToken) {
        query.push(["continuation-token", continuationToken]);
      }
      const response = await this.request({
        method: "GET",
        key: "",
        query,
        operation: "LIST",
        targetLabel: prefix,
      });
      const xml = await response.text();
      for (const entry of xmlContents(xml)) {
        objects.push(entry);
      }
      continuationToken = xmlText(xml, "NextContinuationToken");
    } while (continuationToken);
    return objects;
  }

  async request({
    method,
    key = "",
    query = [],
    headers = {},
    body,
    expectOk = true,
    operation = method,
    targetLabel = key || this.bucket,
    maxAttempts = this.maxAttempts,
    timeoutMs = this.requestTimeoutMs,
  }) {
    const endpoint = new URL(this.endpoint);
    const canonicalUri = canonicalS3Uri(endpoint, this.bucket, key);
    const canonicalQuery = canonicalQueryString(query);
    const target = `${endpoint.protocol}//${endpoint.host}${canonicalUri}${
      canonicalQuery ? `?${canonicalQuery}` : ""
    }`;
    const attempts = Math.max(1, maxAttempts);

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const now = new Date();
      const amzDate = formatAmzDate(now);
      const dateStamp = amzDate.slice(0, 8);
      const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
      const signedHeadersMap = normalizeHeaders({
        ...headers,
        host: endpoint.host,
        "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
        "x-amz-date": amzDate,
      });
      const signedHeaderNames = Object.keys(signedHeadersMap).sort();
      const canonicalHeaders = signedHeaderNames
        .map((name) => `${name}:${signedHeadersMap[name]}\n`)
        .join("");
      const signedHeaders = signedHeaderNames.join(";");
      const canonicalRequest = [
        method,
        canonicalUri,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        "UNSIGNED-PAYLOAD",
      ].join("\n");
      const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credentialScope,
        await sha256Hex(canonicalRequest),
      ].join("\n");
      const signingKey = await signingKeyBytes(this.secretAccessKey, dateStamp, this.region, "s3");
      const signature = toHex(await hmac(signingKey, stringToSign));
      const authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

      const requestHeaders = new Headers();
      for (const [name, value] of Object.entries(signedHeadersMap)) {
        if (name !== "host") {
          requestHeaders.set(name, value);
        }
      }
      requestHeaders.set("authorization", authorization);

      let response;
      try {
        response = await fetch(target, {
          method,
          headers: requestHeaders,
          body,
          ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
        });
      } catch (error) {
        if (attempt < attempts) {
          const delayMs = computeRetryDelayMs(attempt, this.retryBaseDelayMs, this.retryMaxDelayMs);
          console.warn(
            JSON.stringify({
              event: "secondary_s3_request_retry",
              operation,
              target: targetLabel,
              attempt,
              maxAttempts: attempts,
              delayMs,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          await sleepMs(delayMs);
          continue;
        }
        throw error;
      }

      if (isRetryableS3Status(response.status) && attempt < attempts) {
        const delayMs = computeRetryDelayMs(attempt, this.retryBaseDelayMs, this.retryMaxDelayMs);
        await cancelResponseBody(response);
        console.warn(
          JSON.stringify({
            event: "secondary_s3_request_retry",
            operation,
            target: targetLabel,
            attempt,
            maxAttempts: attempts,
            delayMs,
            status: response.status,
          }),
        );
        await sleepMs(delayMs);
        continue;
      }

      if (expectOk) {
        await assertOk(response, operation, targetLabel);
      }
      return response;
    }

    throw new Error(`S3 ${operation} ${targetLabel} exhausted ${attempts} attempts.`);
  }
}

function objectMetadataHeaders(metadata) {
  return {
    "cache-control": metadata.cacheControl || DEFAULT_CACHE_CONTROL,
    "content-disposition": `attachment; filename="${metadata.filename}"`,
    "content-type": metadata.contentType || "application/octet-stream",
  };
}

async function assertOk(response, operation, key) {
  if (response.ok) {
    return;
  }
  let body = "";
  try {
    body = await response.text();
  } catch {
    body = "";
  }
  throw new Error(
    `S3 ${operation} ${key} failed with HTTP ${response.status}${body ? `: ${body.slice(0, 600)}` : "."}`,
  );
}

export function deriveReleaseTag(manifest) {
  const explicitVersion = manifest?.codexVersion || manifest?.derived?.codexVersion || "";
  if (explicitVersion) {
    return `codex-app-${sanitizeTagPart(explicitVersion)}`;
  }

  const windowsAppVersion =
    manifest?.sources?.windows?.appVersion || manifest?.sources?.windows?.architectures?.x64?.appVersion || "";
  const arm = manifest?.sources?.macos?.arm64?.appcast || {};
  const x64 = manifest?.sources?.macos?.x64?.appcast || {};
  if (arm.shortVersionString && arm.shortVersionString === x64.shortVersionString) {
    return `codex-app-${sanitizeTagPart(arm.shortVersionString)}`;
  }
  if (windowsAppVersion) {
    return `codex-app-${sanitizeTagPart(windowsAppVersion)}`;
  }
  return "";
}

export function sanitizeTagPart(value) {
  return String(value)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function workflowInstanceId(releaseTag, salt = "") {
  const base = `${releaseTag}:${salt}`;
  return `secondary-${fnv1a(base).slice(0, 24)}`;
}

function shouldRestartState(state) {
  return state === "errored" || state === "terminated" || state === "unknown";
}

function isActiveWorkflowState(state) {
  return (
    state === "queued" ||
    state === "running" ||
    state === "waiting" ||
    state === "waitingForPause" ||
    state === "paused"
  );
}

export function normalizeWorkflowState(status) {
  if (!status) {
    return "unknown";
  }
  return status.status || status.state || "unknown";
}

export function isTerminalWorkflowState(state) {
  return state === "complete" || state === "errored" || state === "terminated";
}

function assertAuthorized(request, env) {
  const expected = env.SYNC_AUTH_TOKEN;
  if (!expected) {
    throw new NonRetryableMirrorError("SYNC_AUTH_TOKEN secret is not configured.");
  }
  const actual = request.headers.get("authorization") || "";
  if (actual !== `Bearer ${expected}`) {
    throw new NonRetryableMirrorError("Unauthorized.");
  }
}

function assertWorkflowBinding(env) {
  if (!env.SECONDARY_MIRROR_WORKFLOW) {
    throw new NonRetryableMirrorError("SECONDARY_MIRROR_WORKFLOW binding is not configured.");
  }
}

function assertR2Binding(env) {
  if (!env.GLOBAL_R2) {
    throw new NonRetryableMirrorError("GLOBAL_R2 binding is not configured.");
  }
}

async function getWorkflowIfExists(env, id) {
  try {
    return await env.SECONDARY_MIRROR_WORKFLOW.get(id);
  } catch {
    return null;
  }
}

async function readJsonBody(request) {
  const text = await request.text();
  if (!text.trim()) {
    return {};
  }
  return JSON.parse(text);
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(init.headers || {}),
    },
  });
}

function requiredEnv(env, name) {
  const value = env[name];
  if (!value) {
    throw new NonRetryableMirrorError(`${name} is not configured.`);
  }
  return value;
}

function parseBytes(value, fallback, minimum) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    return fallback;
  }
  return parsed;
}

function parseNonNegativeInteger(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function parsePositiveInteger(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}

function isRetryableS3Status(status) {
  return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 505);
}

function isRetryableCopyError(error) {
  const message = error instanceof Error ? error.message : String(error || "");
  const statusMatch = /failed with HTTP (\d+)/.exec(message);
  if (statusMatch) {
    return isRetryableS3Status(Number.parseInt(statusMatch[1], 10));
  }
  return !message.startsWith("S3 ");
}

function computeRetryDelayMs(attempt, baseDelayMs, maxDelayMs) {
  if (baseDelayMs <= 0) {
    return 0;
  }
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exponential * (0.75 + Math.random() * 0.5));
}

async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel();
  } catch {
    // Ignore cancellation errors on broken upstream sockets.
  }
}

function sleepMs(ms) {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function optionalPositiveInt(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

export function withSecondaryPrefix(key, prefix = "") {
  const cleanPfx = cleanPrefix(prefix);
  const cleanKey = String(key || "").replace(/^\/+/, "");
  if (!cleanPfx) {
    return cleanKey;
  }
  return cleanKey ? `${cleanPfx}/${cleanKey}` : cleanPfx;
}

function cleanPrefix(prefix) {
  return String(prefix || "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");
}

function safeKeySegment(value) {
  return sanitizeTagPart(value) || "unknown";
}

function canonicalS3Uri(endpoint, bucket, key) {
  const basePath = endpoint.pathname === "/" ? "" : endpoint.pathname.replace(/\/$/, "");
  const bucketPath = encodeRfc3986(bucket);
  const objectPath = key ? `/${encodeKeyPath(key)}` : "";
  return `${basePath}/${bucketPath}${objectPath}`;
}

function canonicalQueryString(params = []) {
  return params
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)])
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => {
      if (leftKey === rightKey) {
        return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
      }
      return leftKey < rightKey ? -1 : 1;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function normalizeHeaders(headers) {
  const normalized = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    normalized[name.toLowerCase()] = String(value).trim().replace(/\s+/g, " ");
  }
  return normalized;
}

function encodeKeyPath(key) {
  return String(key).split("/").map(encodeRfc3986).join("/");
}

function encodeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

async function signingKeyBytes(secretAccessKey, dateStamp, region, service) {
  const dateKey = await hmac(utf8(`AWS4${secretAccessKey}`), dateStamp);
  const regionKey = await hmac(dateKey, region);
  const serviceKey = await hmac(regionKey, service);
  return hmac(serviceKey, "aws4_request");
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", toBytes(value));
  return toHex(new Uint8Array(digest));
}

async function hmac(keyBytes, value) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, toBytes(value));
  return new Uint8Array(signature);
}

function toBytes(value) {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return utf8(value);
}

function utf8(value) {
  return new TextEncoder().encode(String(value));
}

function toHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fnv1a(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function xmlText(xml, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? decodeXmlText(match[1]) : "";
}

function assertNoXmlError(xml, operation, target) {
  if (!xml || !/<Error[\s>]/i.test(xml)) {
    return;
  }
  const code = xmlText(xml, "Code") || "UnknownError";
  const message = xmlText(xml, "Message") || xml.slice(0, 200);
  throw new Error(`S3 ${operation} ${target} failed with HTTP 500 XML error (${code}: ${message}).`);
}

function xmlContents(xml) {
  const entries = [];
  const contentRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match;
  while ((match = contentRegex.exec(xml))) {
    const block = match[1];
    const key = xmlText(block, "Key");
    if (!key) {
      continue;
    }
    entries.push({
      key,
      size: Number.parseInt(xmlText(block, "Size") || "0", 10),
      lastModified: parseHttpDate(xmlText(block, "LastModified")),
    });
  }
  return entries;
}

function xmlMultipartUploads(xml) {
  const entries = [];
  const uploadRegex = /<Upload>([\s\S]*?)<\/Upload>/g;
  let match;
  while ((match = uploadRegex.exec(xml))) {
    const block = match[1];
    const key = xmlText(block, "Key");
    const uploadId = xmlText(block, "UploadId");
    if (!key || !uploadId) {
      continue;
    }
    entries.push({
      key,
      uploadId,
      initiated: parseHttpDate(xmlText(block, "Initiated")),
    });
  }
  return entries;
}

function decodeXmlText(value) {
  return String(value)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function completeMultipartXml(parts) {
  const body = parts
    .map(
      (part) =>
        `  <Part><PartNumber>${part.partNumber}</PartNumber><ETag>${xmlEscape(part.etag)}</ETag></Part>`,
    )
    .join("\n");
  return `<CompleteMultipartUpload>\n${body}\n</CompleteMultipartUpload>`;
}

function parseHttpDate(value) {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}
