/**
 * Expo config plugin for TerminalX Mobile Live Status:
 * - iOS ActivityKit Live Activities (`NSSupportsLiveActivities` &
 *   `NSSupportsLiveActivitiesFrequentUpdates` in `Info.plist`)
 * - iOS WidgetKit Live Activity app extension target (`TerminalXAgentActivityWidget`)
 *   materialized under `ios/TerminalXAgentActivityWidget/` and embedded into the main
 *   app target's `Embed Foundation Extensions` build phase (idempotent across prebuilds)
 * - Android 16 (API 36) Promoted Ongoing Live Updates (`POST_NOTIFICATIONS` &
 *   `POST_PROMOTED_NOTIFICATIONS` in `AndroidManifest.xml`, safely ignored on
 *   older Android API levels so older `compileSdk` / OS builds never break)
 * - Optional Android audio routing permission (`MODIFY_AUDIO_SETTINGS`) for
 *   hardware-AEC full-duplex voice mode when `expo-two-way-audio` is linked.
 *
 * MIT License — TerminalX Mobile.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  withAndroidManifest,
  withDangerousMod,
  withInfoPlist,
  withXcodeProject,
} from "expo/config-plugins";

/** Android notification permissions required for Android 13+ notifications and Android 16 Live Updates. */
export const ANDROID_LIVE_UPDATE_PERMISSIONS = [
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.POST_PROMOTED_NOTIFICATIONS",
];

/** Additional Android permission enabling hardware-AEC communication routing for full-duplex voice. */
export const ANDROID_TWO_WAY_AUDIO_PERMISSIONS = [
  "android.permission.MODIFY_AUDIO_SETTINGS",
];

/** Canonical iOS WidgetKit extension target & directory name. */
export const WIDGET_EXTENSION_NAME = "TerminalXAgentActivityWidget";

/** Minimum iOS deployment target for WidgetKit ActivityConfiguration Live Activities. */
export const WIDGET_EXTENSION_MIN_IOS_VERSION = "16.2";

/** Swift source files synced into the WidgetKit extension target. */
export const WIDGET_EXTENSION_SWIFT_FILES = [
  "LiveActivityAttributes.swift",
  "TerminalXAgentActivityWidget.swift",
];

/** System frameworks linked exclusively onto the WidgetKit extension target. */
export const WIDGET_EXTENSION_FRAMEWORKS = [
  "WidgetKit.framework",
  "SwiftUI.framework",
];

/** Swift active compilation flag enabling `@main` on `TerminalXLiveActivityWidgetBundle` ONLY in the extension. */
export const WIDGET_EXTENSION_COMPILATION_CONDITION = "TERMINALX_WIDGET_EXTENSION";

/** Copy-files build phase name embedding the `.appex` into the main host app target. */
export const EMBED_EXTENSIONS_PHASE_NAME = "Embed Foundation Extensions";

const DEFAULT_WIDGET_SOURCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../modules/tx-live-activities/ios",
);

const COMMENT_SUFFIX = "_comment";

function isCommentKey(key) {
  return key.endsWith(COMMENT_SUFFIX);
}

function unquote(value) {
  if (value === undefined || value === null) return "";
  return String(value).replace(/^"(.*)"$/, "$1");
}

function quote(value) {
  const clean = unquote(String(value));
  return `"${clean}"`;
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function compareVersions(left, right) {
  const lParts = unquote(String(left || "0")).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const rParts = unquote(String(right || "0")).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(lParts.length, rParts.length);
  for (let i = 0; i < len; i += 1) {
    const l = lParts[i] ?? 0;
    const r = rParts[i] ?? 0;
    if (l !== r) return l > r ? 1 : -1;
  }
  return 0;
}

function maxDeploymentTarget(candidate, minimum = WIDGET_EXTENSION_MIN_IOS_VERSION) {
  const cleanCandidate = unquote(String(candidate || "")).trim();
  if (!cleanCandidate || !/^\d+(\.\d+)*$/.test(cleanCandidate)) {
    return minimum;
  }
  return compareVersions(cleanCandidate, minimum) >= 0 ? cleanCandidate : minimum;
}

function mergeSwiftCompilationConditions(existing, requiredFlag, isDebug) {
  const rawTokens = Array.isArray(existing)
    ? existing.flatMap((entry) => unquote(String(entry)).split(/\s+/))
    : typeof existing === "string"
      ? unquote(existing).split(/\s+/)
      : [];

  const tokens = [];
  const seen = new Set();
  const addToken = (token) => {
    const trimmed = token.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    tokens.push(trimmed);
  };

  addToken("$(inherited)");
  if (isDebug) {
    addToken("DEBUG");
  }
  for (const token of rawTokens) {
    addToken(token);
  }
  addToken(requiredFlag);

  return quote(tokens.join(" "));
}

/**
 * Generates the WidgetKit extension `Info.plist` XML declaring
 * `NSExtensionPointIdentifier = com.apple.widgetkit-extension`.
 */
export function buildWidgetExtensionInfoPlist({
  displayName = "TerminalX Live Activity",
} = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDevelopmentRegion</key>
\t<string>$(DEVELOPMENT_LANGUAGE)</string>
\t<key>CFBundleDisplayName</key>
\t<string>${escapeXml(displayName)}</string>
\t<key>CFBundleExecutable</key>
\t<string>$(EXECUTABLE_NAME)</string>
\t<key>CFBundleIdentifier</key>
\t<string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
\t<key>CFBundleInfoDictionaryVersion</key>
\t<string>6.0</string>
\t<key>CFBundleName</key>
\t<string>$(PRODUCT_NAME)</string>
\t<key>CFBundlePackageType</key>
\t<string>$(PRODUCT_BUNDLE_PACKAGE_TYPE)</string>
\t<key>CFBundleShortVersionString</key>
\t<string>$(MARKETING_VERSION)</string>
\t<key>CFBundleVersion</key>
\t<string>$(CURRENT_PROJECT_VERSION)</string>
\t<key>NSExtension</key>
\t<dict>
\t\t<key>NSExtensionPointIdentifier</key>
\t\t<string>com.apple.widgetkit-extension</string>
\t</dict>
</dict>
</plist>
`;
}

/**
 * Writes `content` to `destPath` only when the file does not exist or its bytes differ,
 * preserving mtimes across repeated prebuilds so Xcode incremental caches stay warm.
 */
function writeFileIfChanged(destPath, content) {
  const next = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  try {
    if (fs.readFileSync(destPath).equals(next)) return false;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  fs.writeFileSync(destPath, next);
  return true;
}

/**
 * Copies `srcPath` to `destPath` only when the destination does not exist or its bytes differ,
 * preserving mtimes across repeated prebuilds so Xcode does not recompile unchanged Swift sources.
 */
function copyFileIfChanged(srcPath, destPath) {
  return writeFileIfChanged(destPath, fs.readFileSync(srcPath));
}

/**
 * Materializes `ios/TerminalXAgentActivityWidget/` containing `Info.plist`,
 * `LiveActivityAttributes.swift`, and `TerminalXAgentActivityWidget.swift`
 * synced from `mobile/modules/tx-live-activities/ios/`. Idempotent across runs.
 */
export function materializeWidgetExtensionFiles({
  platformProjectRoot,
  sourceDir = DEFAULT_WIDGET_SOURCE_DIR,
  extensionName = WIDGET_EXTENSION_NAME,
  displayName = "TerminalX Live Activity",
}) {
  const extensionDir = path.join(platformProjectRoot, extensionName);
  fs.mkdirSync(extensionDir, { recursive: true });

  const infoPlistPath = path.join(extensionDir, "Info.plist");
  writeFileIfChanged(infoPlistPath, buildWidgetExtensionInfoPlist({ displayName }));

  const copiedFiles = [];
  for (const fileName of WIDGET_EXTENSION_SWIFT_FILES) {
    const srcPath = path.join(sourceDir, fileName);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`with-live-activities: missing required widget Swift source ${srcPath}`);
    }
    const destPath = path.join(extensionDir, fileName);
    copyFileIfChanged(srcPath, destPath);
    copiedFiles.push(destPath);
  }

  return {
    extensionDir,
    infoPlistPath,
    swiftFiles: copiedFiles,
  };
}

function findMainAppTarget(xcodeProject) {
  const targets = xcodeProject.pbxNativeTargetSection() || {};
  for (const key of Object.keys(targets)) {
    if (isCommentKey(key)) continue;
    const target = targets[key];
    if (target && unquote(target.productType) === "com.apple.product-type.application") {
      return { uuid: key, target };
    }
  }
  const first = xcodeProject.getFirstTarget();
  return first ? { uuid: first.uuid, target: first.firstTarget } : null;
}

function findNativeTargetByName(xcodeProject, targetName) {
  const targets = xcodeProject.pbxNativeTargetSection() || {};
  for (const key of Object.keys(targets)) {
    if (isCommentKey(key)) continue;
    const target = targets[key];
    if (target && unquote(target.name) === targetName) {
      return { uuid: key, target };
    }
  }
  return null;
}

function getBuildConfigsForTarget(xcodeProject, nativeTarget) {
  const configLists = xcodeProject.pbxXCConfigurationList() || {};
  const allConfigs = xcodeProject.pbxXCBuildConfigurationSection() || {};
  const list = configLists[nativeTarget?.buildConfigurationList];
  if (!list || !Array.isArray(list.buildConfigurations)) {
    return [];
  }
  const result = [];
  for (const entry of list.buildConfigurations) {
    const cfg = allConfigs[entry.value];
    if (cfg) {
      result.push({ uuid: entry.value, config: cfg });
    }
  }
  return result;
}

function findBuildPhaseForTarget(xcodeProject, nativeTarget, isa, matchFn) {
  const section = xcodeProject.hash.project.objects[isa] || {};
  for (const entry of nativeTarget.buildPhases || []) {
    const phase = section[entry.value];
    if (!phase) continue;
    if (!matchFn || matchFn(phase, entry)) {
      return { uuid: entry.value, phase, entry };
    }
  }
  return null;
}

function ensureWidgetPbxGroup(xcodeProject, extensionName, fileNames) {
  const objects = xcodeProject.hash.project.objects;
  const groups = objects.PBXGroup;
  const fileRefs = objects.PBXFileReference;

  let groupUuid = null;
  let groupObj = null;
  for (const key of Object.keys(groups)) {
    if (isCommentKey(key)) continue;
    const group = groups[key];
    if (group && (unquote(group.name) === extensionName || unquote(group.path) === extensionName)) {
      groupUuid = key;
      groupObj = group;
      break;
    }
  }

  if (!groupObj) {
    groupUuid = xcodeProject.generateUuid();
    groupObj = {
      isa: "PBXGroup",
      children: [],
      name: extensionName,
      path: extensionName,
      sourceTree: '"<group>"',
    };
    groups[groupUuid] = groupObj;
    groups[`${groupUuid}${COMMENT_SUFFIX}`] = extensionName;
  } else {
    groupObj.children = Array.isArray(groupObj.children) ? groupObj.children : [];
    groupObj.name = groupObj.name || extensionName;
    groupObj.path = groupObj.path || extensionName;
    groupObj.sourceTree = groupObj.sourceTree || '"<group>"';
  }

  // Attach widget group to root PBXGroup if not already attached
  const firstProject = xcodeProject.getFirstProject().firstProject;
  const mainGroup = groups[firstProject.mainGroup];
  if (mainGroup && Array.isArray(mainGroup.children)) {
    const alreadyAttached = mainGroup.children.some((child) => child.value === groupUuid);
    if (!alreadyAttached) {
      mainGroup.children.push({ value: groupUuid, comment: extensionName });
    }
  }

  // Ensure each file has a single PBXFileReference inside the widget group
  const fileRefByName = new Map();
  for (const child of groupObj.children) {
    const ref = fileRefs[child.value];
    if (!ref) continue;
    const name = unquote(ref.path || ref.name);
    if (name) {
      fileRefByName.set(name, child.value);
    }
  }

  for (const fileName of fileNames) {
    if (fileRefByName.has(fileName)) continue;
    const fileRefUuid = xcodeProject.generateUuid();
    const isSwift = fileName.endsWith(".swift");
    fileRefs[fileRefUuid] = {
      isa: "PBXFileReference",
      fileEncoding: 4,
      lastKnownFileType: isSwift ? "sourcecode.swift" : "text.plist.xml",
      name: quote(fileName),
      path: quote(fileName),
      sourceTree: '"<group>"',
    };
    fileRefs[`${fileRefUuid}${COMMENT_SUFFIX}`] = fileName;
    groupObj.children.push({ value: fileRefUuid, comment: fileName });
    fileRefByName.set(fileName, fileRefUuid);
  }

  return { groupUuid, groupObj, fileRefByName };
}

function ensureTargetBuildFile(xcodeProject, phase, fileRefUuid, fileName, groupComment, settings) {
  const buildFiles = xcodeProject.pbxBuildFileSection();
  phase.files = Array.isArray(phase.files) ? phase.files : [];

  for (const entry of phase.files) {
    const bf = buildFiles[entry.value];
    if (bf && bf.fileRef === fileRefUuid) {
      if (settings) {
        bf.settings = { ...(bf.settings || {}), ...settings };
      }
      return entry.value;
    }
  }

  const buildFileUuid = xcodeProject.generateUuid();
  const buildFileObj = {
    isa: "PBXBuildFile",
    fileRef: fileRefUuid,
    fileRef_comment: fileName,
  };
  if (settings) {
    buildFileObj.settings = settings;
  }
  buildFiles[buildFileUuid] = buildFileObj;
  buildFiles[`${buildFileUuid}${COMMENT_SUFFIX}`] = `${fileName} in ${groupComment}`;
  phase.files.push({
    value: buildFileUuid,
    comment: `${fileName} in ${groupComment}`,
  });
  return buildFileUuid;
}

function ensureFrameworkLinkedToTarget(xcodeProject, frameworksPhase, frameworkName) {
  const objects = xcodeProject.hash.project.objects;
  const fileRefs = objects.PBXFileReference;
  const sdkPath = `System/Library/Frameworks/${frameworkName}`;

  let fileRefUuid = null;
  for (const key of Object.keys(fileRefs)) {
    if (isCommentKey(key)) continue;
    const ref = fileRefs[key];
    if (!ref) continue;
    if (unquote(ref.path) === sdkPath || unquote(ref.name) === frameworkName) {
      fileRefUuid = key;
      break;
    }
  }

  if (!fileRefUuid) {
    fileRefUuid = xcodeProject.generateUuid();
    fileRefs[fileRefUuid] = {
      isa: "PBXFileReference",
      lastKnownFileType: "wrapper.framework",
      name: quote(frameworkName),
      path: quote(sdkPath),
      sourceTree: "SDKROOT",
    };
    fileRefs[`${fileRefUuid}${COMMENT_SUFFIX}`] = frameworkName;

    const frameworksGroup = xcodeProject.pbxGroupByName("Frameworks");
    if (frameworksGroup && Array.isArray(frameworksGroup.children)) {
      const existsInGroup = frameworksGroup.children.some((c) => c.value === fileRefUuid);
      if (!existsInGroup) {
        frameworksGroup.children.push({ value: fileRefUuid, comment: frameworkName });
      }
    }
  }

  return ensureTargetBuildFile(xcodeProject, frameworksPhase, fileRefUuid, frameworkName, "Frameworks");
}

function ensureEmbedExtensionPhase(
  xcodeProject,
  mainTargetUuid,
  mainTarget,
  extensionTarget,
  extensionName,
  newlyCreatedCopyPhaseUuids,
) {
  const objects = xcodeProject.hash.project.objects;
  const copyPhases = objects.PBXCopyFilesBuildPhase;
  const buildFiles = objects.PBXBuildFile;
  const appexName = `${extensionName}.appex`;
  const productRefUuid = extensionTarget.productReference;

  // Locate an existing "Embed Foundation Extensions" phase on the main app target
  let embedPhaseInfo = findBuildPhaseForTarget(
    xcodeProject,
    mainTarget,
    "PBXCopyFilesBuildPhase",
    (phase, entry) =>
      unquote(phase.name) === EMBED_EXTENSIONS_PHASE_NAME ||
      entry.comment === EMBED_EXTENSIONS_PHASE_NAME,
  );

  // If `addTarget` just created a "Copy Files" phase on the main target:
  // - If we don't have an "Embed Foundation Extensions" phase yet, promote/rename it.
  // - If we already have one, remove the duplicate temporary "Copy Files" phase.
  for (const phaseUuid of newlyCreatedCopyPhaseUuids) {
    const phase = copyPhases[phaseUuid];
    if (!phase) continue;
    const phaseEntry = (mainTarget.buildPhases || []).find((bp) => bp.value === phaseUuid);
    if (!embedPhaseInfo && phaseEntry) {
      phase.name = quote(EMBED_EXTENSIONS_PHASE_NAME);
      phase.dstPath = '""';
      phase.dstSubfolderSpec = 13;
      copyPhases[`${phaseUuid}${COMMENT_SUFFIX}`] = EMBED_EXTENSIONS_PHASE_NAME;
      phaseEntry.comment = EMBED_EXTENSIONS_PHASE_NAME;
      embedPhaseInfo = { uuid: phaseUuid, phase, entry: phaseEntry };
    } else if (embedPhaseInfo && embedPhaseInfo.uuid !== phaseUuid) {
      // Remove duplicate Copy Files phase created by addTarget
      mainTarget.buildPhases = (mainTarget.buildPhases || []).filter((bp) => bp.value !== phaseUuid);
      delete copyPhases[phaseUuid];
      delete copyPhases[`${phaseUuid}${COMMENT_SUFFIX}`];
    }
  }

  if (!embedPhaseInfo) {
    const created = xcodeProject.addBuildPhase(
      [],
      "PBXCopyFilesBuildPhase",
      EMBED_EXTENSIONS_PHASE_NAME,
      mainTargetUuid,
      "app_extension",
      '""',
    );
    const phaseEntry = (mainTarget.buildPhases || []).find((bp) => bp.value === created.uuid);
    embedPhaseInfo = { uuid: created.uuid, phase: created.buildPhase, entry: phaseEntry };
  }

  const embedPhase = embedPhaseInfo.phase;
  embedPhase.name = quote(EMBED_EXTENSIONS_PHASE_NAME);
  embedPhase.dstPath = '""';
  embedPhase.dstSubfolderSpec = 13;
  copyPhases[`${embedPhaseInfo.uuid}${COMMENT_SUFFIX}`] = EMBED_EXTENSIONS_PHASE_NAME;
  if (embedPhaseInfo.entry) {
    embedPhaseInfo.entry.comment = EMBED_EXTENSIONS_PHASE_NAME;
  }

  // Deduplicate any existing references to the `.appex` product in this phase
  embedPhase.files = Array.isArray(embedPhase.files) ? embedPhase.files : [];
  let keptBuildFileUuid = null;
  const dedupedFiles = [];
  for (const entry of embedPhase.files) {
    const bf = buildFiles[entry.value];
    if (bf && bf.fileRef === productRefUuid) {
      if (!keptBuildFileUuid) {
        keptBuildFileUuid = entry.value;
        bf.settings = { ...(bf.settings || {}), ATTRIBUTES: ["RemoveHeadersOnCopy"] };
        buildFiles[`${entry.value}${COMMENT_SUFFIX}`] = `${appexName} in ${EMBED_EXTENSIONS_PHASE_NAME}`;
        entry.comment = `${appexName} in ${EMBED_EXTENSIONS_PHASE_NAME}`;
        dedupedFiles.push(entry);
      }
      continue;
    }
    dedupedFiles.push(entry);
  }
  embedPhase.files = dedupedFiles;

  if (!keptBuildFileUuid && productRefUuid) {
    // Reuse an existing PBXBuildFile pointing to productRefUuid if addTarget created one
    let existingBfUuid = null;
    for (const key of Object.keys(buildFiles)) {
      if (isCommentKey(key)) continue;
      if (buildFiles[key]?.fileRef === productRefUuid) {
        existingBfUuid = key;
        break;
      }
    }
    if (existingBfUuid) {
      buildFiles[existingBfUuid].settings = {
        ...(buildFiles[existingBfUuid].settings || {}),
        ATTRIBUTES: ["RemoveHeadersOnCopy"],
      };
      buildFiles[`${existingBfUuid}${COMMENT_SUFFIX}`] = `${appexName} in ${EMBED_EXTENSIONS_PHASE_NAME}`;
      embedPhase.files.push({
        value: existingBfUuid,
        comment: `${appexName} in ${EMBED_EXTENSIONS_PHASE_NAME}`,
      });
    } else {
      ensureTargetBuildFile(
        xcodeProject,
        embedPhase,
        productRefUuid,
        appexName,
        EMBED_EXTENSIONS_PHASE_NAME,
        { ATTRIBUTES: ["RemoveHeadersOnCopy"] },
      );
    }
  }

  return embedPhaseInfo;
}

/**
 * Idempotently configures the `TerminalXAgentActivityWidget` iOS WidgetKit
 * `app_extension` target inside an Expo/Xcode `pbxProject` instance.
 *
 * @param {any} xcodeProject
 * @param {{
 *   mainBundleId?: string,
 *   extensionName?: string,
 *   deploymentTarget?: string,
 *   marketingVersion?: string,
 *   currentProjectVersion?: string,
 * }} [options]
 */
export function applyWidgetExtensionXcodeProject(
  xcodeProject,
  {
    mainBundleId,
    extensionName = WIDGET_EXTENSION_NAME,
    deploymentTarget,
    marketingVersion,
    currentProjectVersion,
  } = {},
) {
  const objects = xcodeProject.hash.project.objects;
  objects.PBXTargetDependency = objects.PBXTargetDependency || {};
  objects.PBXContainerItemProxy = objects.PBXContainerItemProxy || {};
  objects.PBXCopyFilesBuildPhase = objects.PBXCopyFilesBuildPhase || {};
  objects.PBXSourcesBuildPhase = objects.PBXSourcesBuildPhase || {};
  objects.PBXFrameworksBuildPhase = objects.PBXFrameworksBuildPhase || {};
  objects.PBXResourcesBuildPhase = objects.PBXResourcesBuildPhase || {};
  objects.PBXBuildFile = objects.PBXBuildFile || {};
  objects.PBXFileReference = objects.PBXFileReference || {};
  objects.PBXGroup = objects.PBXGroup || {};

  const mainApp = findMainAppTarget(xcodeProject);
  if (!mainApp) {
    throw new Error("with-live-activities: unable to locate main iOS application target in Xcode project");
  }

  const mainConfigs = getBuildConfigsForTarget(xcodeProject, mainApp.target);
  const mainConfigByName = new Map(mainConfigs.map(({ config }) => [config.name, config.buildSettings || {}]));

  const readMainSetting = (key, preferredConfigName) => {
    if (preferredConfigName) {
      const preferred = mainConfigByName.get(preferredConfigName)?.[key];
      if (preferred !== undefined && unquote(String(preferred)).trim().length > 0) {
        return preferred;
      }
    }
    for (const { config } of mainConfigs) {
      const val = config.buildSettings?.[key];
      if (val !== undefined && unquote(String(val)).trim().length > 0) {
        return val;
      }
    }
    return undefined;
  };

  const resolvedMainBundleId = unquote(
    mainBundleId || readMainSetting("PRODUCT_BUNDLE_IDENTIFIER") || "ai.terminalx.mobile",
  );
  const extensionBundleId = `${resolvedMainBundleId}.${extensionName}`;

  const mainDeploymentTarget = readMainSetting("IPHONEOS_DEPLOYMENT_TARGET");
  const effectiveDeploymentTarget = maxDeploymentTarget(
    deploymentTarget || mainDeploymentTarget,
    WIDGET_EXTENSION_MIN_IOS_VERSION,
  );
  const swiftVersion = unquote(readMainSetting("SWIFT_VERSION") || "5.9");
  const resolvedMarketingVersion = unquote(
    marketingVersion || readMainSetting("MARKETING_VERSION") || "1.0",
  );
  const resolvedBuildVersion = unquote(
    currentProjectVersion || readMainSetting("CURRENT_PROJECT_VERSION") || "1",
  );

  // Create or reuse the `app_extension` target
  let existingExt = findNativeTargetByName(xcodeProject, extensionName);
  const copyPhaseKeysBefore = new Set(
    Object.keys(objects.PBXCopyFilesBuildPhase).filter((k) => !isCommentKey(k)),
  );

  let extensionTargetUuid;
  let extensionTarget;

  if (!existingExt) {
    const added = xcodeProject.addTarget(
      extensionName,
      "app_extension",
      extensionName,
      extensionBundleId,
    );
    extensionTargetUuid = added.uuid;
    extensionTarget = added.pbxNativeTarget;

    // Clean `undefined` properties that `xcode`'s `addProductFile` leaves on the `.appex` fileRef
    const productRef = objects.PBXFileReference[extensionTarget.productReference];
    if (productRef) {
      for (const prop of Object.keys(productRef)) {
        if (productRef[prop] === undefined) {
          delete productRef[prop];
        }
      }
    }
  } else {
    extensionTargetUuid = existingExt.uuid;
    extensionTarget = existingExt.target;
  }

  const newlyCreatedCopyPhaseUuids = Object.keys(objects.PBXCopyFilesBuildPhase).filter(
    (k) => !isCommentKey(k) && !copyPhaseKeysBefore.has(k),
  );

  // Configure extension target build settings (Debug & Release)
  const extConfigs = getBuildConfigsForTarget(xcodeProject, extensionTarget);
  for (const { config } of extConfigs) {
    config.buildSettings = config.buildSettings || {};
    const settings = config.buildSettings;
    const isDebug = config.name === "Debug";

    settings.PRODUCT_BUNDLE_IDENTIFIER = quote(extensionBundleId);
    settings.PRODUCT_NAME = quote("$(TARGET_NAME)");
    settings.INFOPLIST_FILE = quote(`${extensionName}/Info.plist`);
    settings.IPHONEOS_DEPLOYMENT_TARGET = effectiveDeploymentTarget;
    settings.SKIP_INSTALL = "YES";
    settings.APPLICATION_EXTENSION_API_ONLY = "YES";
    settings.GENERATE_INFOPLIST_FILE = "NO";
    settings.SWIFT_VERSION = swiftVersion;
    settings.TARGETED_DEVICE_FAMILY = '"1,2"';
    settings.MARKETING_VERSION = resolvedMarketingVersion;
    settings.CURRENT_PROJECT_VERSION = resolvedBuildVersion;
    settings.LD_RUNPATH_SEARCH_PATHS =
      '"$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks"';
    settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS = mergeSwiftCompilationConditions(
      settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS,
      WIDGET_EXTENSION_COMPILATION_CONDITION,
      isDebug,
    );

    const inheritedTeam = readMainSetting("DEVELOPMENT_TEAM", config.name);
    if (inheritedTeam !== undefined) {
      settings.DEVELOPMENT_TEAM = inheritedTeam;
    }
  }

  // Propagate TargetAttributes (DevelopmentTeam) when available on the main target
  const inheritedTeamAny = readMainSetting("DEVELOPMENT_TEAM");
  const rootProject = xcodeProject.getFirstProject().firstProject;
  rootProject.attributes = rootProject.attributes || {};
  rootProject.attributes.TargetAttributes = rootProject.attributes.TargetAttributes || {};
  const existingTargetAttrs = rootProject.attributes.TargetAttributes[extensionTargetUuid] || {};
  rootProject.attributes.TargetAttributes[extensionTargetUuid] = {
    ...existingTargetAttrs,
    ...(inheritedTeamAny ? { DevelopmentTeam: unquote(String(inheritedTeamAny)) } : {}),
  };

  // Ensure PBXGroup & file references for Info.plist + Swift sources
  const { fileRefByName } = ensureWidgetPbxGroup(xcodeProject, extensionName, [
    "Info.plist",
    ...WIDGET_EXTENSION_SWIFT_FILES,
  ]);

  // Ensure extension target's Sources build phase compiles the widget Swift sources
  let sourcesPhaseInfo = findBuildPhaseForTarget(
    xcodeProject,
    extensionTarget,
    "PBXSourcesBuildPhase",
  );
  if (!sourcesPhaseInfo) {
    const created = xcodeProject.addBuildPhase(
      [],
      "PBXSourcesBuildPhase",
      "Sources",
      extensionTargetUuid,
    );
    sourcesPhaseInfo = { uuid: created.uuid, phase: created.buildPhase };
  }
  for (const swiftFile of WIDGET_EXTENSION_SWIFT_FILES) {
    const fileRefUuid = fileRefByName.get(swiftFile);
    if (fileRefUuid) {
      ensureTargetBuildFile(xcodeProject, sourcesPhaseInfo.phase, fileRefUuid, swiftFile, "Sources");
    }
  }

  // Ensure extension target's Frameworks build phase links WidgetKit & SwiftUI
  let frameworksPhaseInfo = findBuildPhaseForTarget(
    xcodeProject,
    extensionTarget,
    "PBXFrameworksBuildPhase",
  );
  if (!frameworksPhaseInfo) {
    const created = xcodeProject.addBuildPhase(
      [],
      "PBXFrameworksBuildPhase",
      "Frameworks",
      extensionTargetUuid,
    );
    frameworksPhaseInfo = { uuid: created.uuid, phase: created.buildPhase };
  }
  for (const frameworkName of WIDGET_EXTENSION_FRAMEWORKS) {
    ensureFrameworkLinkedToTarget(xcodeProject, frameworksPhaseInfo.phase, frameworkName);
  }

  // Ensure extension target has a Resources build phase
  const resourcesPhaseInfo = findBuildPhaseForTarget(
    xcodeProject,
    extensionTarget,
    "PBXResourcesBuildPhase",
  );
  if (!resourcesPhaseInfo) {
    xcodeProject.addBuildPhase([], "PBXResourcesBuildPhase", "Resources", extensionTargetUuid);
  }

  // Ensure main target depends on the extension target (idempotently)
  mainApp.target.dependencies = Array.isArray(mainApp.target.dependencies)
    ? mainApp.target.dependencies
    : [];
  const hasDependency = mainApp.target.dependencies.some(
    (dep) => objects.PBXTargetDependency[dep.value]?.target === extensionTargetUuid,
  );
  if (!hasDependency) {
    xcodeProject.addTargetDependency(mainApp.uuid, [extensionTargetUuid]);
  }

  // Embed `.appex` in main app target's `Embed Foundation Extensions` copy-files build phase
  ensureEmbedExtensionPhase(
    xcodeProject,
    mainApp.uuid,
    mainApp.target,
    extensionTarget,
    extensionName,
    newlyCreatedCopyPhaseUuids,
  );

  return {
    extensionTargetUuid,
    extensionBundleId,
    deploymentTarget: effectiveDeploymentTarget,
  };
}

/**
 * Enables iOS ActivityKit Live Activities and frequent lock-screen/Dynamic Island updates in `Info.plist`.
 */
export function applyLiveActivitiesInfoPlist(infoPlist = {}) {
  return {
    ...infoPlist,
    NSSupportsLiveActivities: true,
    NSSupportsLiveActivitiesFrequentUpdates: true,
  };
}

/**
 * Ensures `AndroidManifest.xml` declares `POST_NOTIFICATIONS` and
 * `POST_PROMOTED_NOTIFICATIONS` (plus `MODIFY_AUDIO_SETTINGS` when enabled)
 * without duplicating entries or breaking older Android API builds.
 */
export function applyLiveUpdatesAndroidManifest(manifest = {}, { includeTwoWayAudio = true } = {}) {
  const existing = Array.isArray(manifest["uses-permission"])
    ? [...manifest["uses-permission"]]
    : [];

  const declared = new Set(
    existing
      .map((entry) => entry?.$?.["android:name"])
      .filter((name) => typeof name === "string" && name.length > 0),
  );

  const requiredPermissions = includeTwoWayAudio
    ? [...ANDROID_LIVE_UPDATE_PERMISSIONS, ...ANDROID_TWO_WAY_AUDIO_PERMISSIONS]
    : [...ANDROID_LIVE_UPDATE_PERMISSIONS];

  for (const permission of requiredPermissions) {
    if (!declared.has(permission)) {
      existing.push({
        $: {
          "android:name": permission,
        },
      });
      declared.add(permission);
    }
  }

  return {
    ...manifest,
    "uses-permission": existing,
  };
}

/**
 * Configures iOS `Info.plist`, materializes and embeds the `TerminalXAgentActivityWidget`
 * WidgetKit extension target in the iOS Xcode project, and configures Android
 * `AndroidManifest.xml` for Android 16 Promoted Live Updates and full-duplex audio routing.
 */
export function withLiveActivities(config, options = {}) {
  const extensionName = options.extensionName || WIDGET_EXTENSION_NAME;
  const widgetDisplayName = options.widgetDisplayName || "TerminalX Live Activity";

  let next = withInfoPlist(config, (mod) => {
    mod.modResults = applyLiveActivitiesInfoPlist(mod.modResults);
    return mod;
  });

  next = withDangerousMod(next, [
    "ios",
    async (mod) => {
      materializeWidgetExtensionFiles({
        platformProjectRoot: mod.modRequest.platformProjectRoot,
        sourceDir: options.widgetSourceDir || DEFAULT_WIDGET_SOURCE_DIR,
        extensionName,
        displayName: widgetDisplayName,
      });
      return mod;
    },
  ]);

  next = withXcodeProject(next, (mod) => {
    applyWidgetExtensionXcodeProject(mod.modResults, {
      mainBundleId: mod.ios?.bundleIdentifier,
      extensionName,
      deploymentTarget: options.deploymentTarget,
      marketingVersion: mod.version,
      currentProjectVersion: mod.ios?.buildNumber,
    });
    return mod;
  });

  return withAndroidManifest(next, (mod) => {
    mod.modResults.manifest = applyLiveUpdatesAndroidManifest(mod.modResults.manifest, options);
    return mod;
  });
}

export default withLiveActivities;
