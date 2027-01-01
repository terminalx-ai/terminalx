/**
 * Expo config plugin for TerminalX Mobile E2EE Rich Push Notifications:
 * - Materializes `ios/TerminalXNotificationService/` (`Info.plist`,
 *   `TerminalXNotificationService.entitlements`, `PushCryptoCore.swift`,
 *   `NotificationService.swift`)
 * - Adds a shared `keychain-access-groups` entitlement (`$(AppIdentifierPrefix)<mainBundleId>`)
 *   and `TerminalXPushKeychainGroup` Info.plist entry to BOTH the main app and
 *   the Notification Service Extension so the extension can decrypt E2EE push
 *   envelopes while the app is closed and the device is locked
 * - Adds the `TerminalXNotificationService` (`app_extension`) target to
 *   `TerminalX.xcodeproj` and embeds `.appex` into `Embed Foundation Extensions`
 *   (idempotent across prebuilds).
 *
 * MIT License — TerminalX Mobile.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withXcodeProject,
} from "expo/config-plugins";

export const NSE_EXTENSION_NAME = "TerminalXNotificationService";
export const NSE_BUNDLE_ID_SUFFIX = "NotificationService";
export const NSE_MIN_IOS_VERSION = "16.2";
export const NSE_SWIFT_FILES = ["PushCryptoCore.swift", "NotificationService.swift"];
export const NSE_FRAMEWORKS = ["UserNotifications.framework", "Security.framework"];
export const EMBED_EXTENSIONS_PHASE_NAME = "Embed Foundation Extensions";
export const KEYCHAIN_GROUP_INFO_KEY = "TerminalXPushKeychainGroup";

const DEFAULT_NSE_SOURCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../modules/tx-push-crypto/ios",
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
  return `"${unquote(String(value))}"`;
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

function maxDeploymentTarget(candidate, minimum = NSE_MIN_IOS_VERSION) {
  const cleanCandidate = unquote(String(candidate || "")).trim();
  if (!cleanCandidate || !/^\d+(\.\d+)*$/.test(cleanCandidate)) {
    return minimum;
  }
  return compareVersions(cleanCandidate, minimum) >= 0 ? cleanCandidate : minimum;
}

export function buildKeychainAccessGroup(mainBundleId) {
  return `$(AppIdentifierPrefix)${unquote(mainBundleId)}`;
}

/**
 * @param {{ displayName?: string, keychainAccessGroup?: string }} [options]
 */
export function buildNseInfoPlist({
  displayName = "TerminalX Notification Service",
  keychainAccessGroup = "",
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
\t\t<string>com.apple.usernotifications.service</string>
\t\t<key>NSExtensionPrincipalClass</key>
\t\t<string>$(PRODUCT_MODULE_NAME).NotificationService</string>
\t</dict>
\t<key>${KEYCHAIN_GROUP_INFO_KEY}</key>
\t<string>${escapeXml(keychainAccessGroup)}</string>
</dict>
</plist>
`;
}

export function buildNseEntitlementsPlist(keychainAccessGroup) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>keychain-access-groups</key>
\t<array>
\t\t<string>${escapeXml(keychainAccessGroup)}</string>
\t</array>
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

export function materializeNseFiles({
  platformProjectRoot,
  sourceDir = DEFAULT_NSE_SOURCE_DIR,
  extensionName = NSE_EXTENSION_NAME,
  displayName = "TerminalX Notification Service",
  mainBundleId = "com.terminalx.next.mobile",
}) {
  const destDir = path.join(platformProjectRoot, extensionName);
  fs.mkdirSync(destDir, { recursive: true });

  const keychainGroup = buildKeychainAccessGroup(mainBundleId);
  writeFileIfChanged(
    path.join(destDir, "Info.plist"),
    buildNseInfoPlist({ displayName, keychainAccessGroup: keychainGroup }),
  );
  writeFileIfChanged(
    path.join(destDir, `${extensionName}.entitlements`),
    buildNseEntitlementsPlist(keychainGroup),
  );

  for (const fileName of NSE_SWIFT_FILES) {
    const src = path.join(sourceDir, fileName);
    if (!fs.existsSync(src)) {
      throw new Error(`with-notification-service-extension: missing Swift source ${src}`);
    }
    copyFileIfChanged(src, path.join(destDir, fileName));
  }
}

function findMainAppTarget(xcodeProject) {
  const nativeTargets = xcodeProject.hash.project.objects.PBXNativeTarget || {};
  for (const uuid of Object.keys(nativeTargets)) {
    if (isCommentKey(uuid)) continue;
    const target = nativeTargets[uuid];
    if (target && unquote(target.productType) === "com.apple.product-type.application") {
      return { uuid, target };
    }
  }
  return null;
}

function findNativeTargetByName(xcodeProject, name) {
  const nativeTargets = xcodeProject.hash.project.objects.PBXNativeTarget || {};
  for (const uuid of Object.keys(nativeTargets)) {
    if (isCommentKey(uuid)) continue;
    const target = nativeTargets[uuid];
    if (target && unquote(target.name) === name) {
      return { uuid, target };
    }
  }
  return null;
}

function getBuildConfigsForTarget(xcodeProject, target) {
  const objects = xcodeProject.hash.project.objects;
  const list = objects.XCConfigurationList?.[target.buildConfigurationList];
  if (!list || !Array.isArray(list.buildConfigurations)) return [];
  const results = [];
  for (const ref of list.buildConfigurations) {
    const config = objects.XCBuildConfiguration?.[ref.value];
    if (config) {
      results.push({ uuid: ref.value, config });
    }
  }
  return results;
}

function findBuildPhaseForTarget(xcodeProject, target, phaseType, predicate = () => true) {
  const phaseTable = xcodeProject.hash.project.objects[phaseType] || {};
  for (const entry of target.buildPhases || []) {
    const phase = phaseTable[entry.value];
    if (phase && predicate(phase, entry)) {
      return { uuid: entry.value, phase, entry };
    }
  }
  return null;
}

function ensureTargetBuildFile(xcodeProject, phase, fileRefUuid, fileName, groupComment, settings) {
  const objects = xcodeProject.hash.project.objects;
  const buildFiles = objects.PBXBuildFile;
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

function ensureNsePbxGroup(xcodeProject, extensionName, fileNames) {
  const objects = xcodeProject.hash.project.objects;
  const groups = objects.PBXGroup;
  const fileRefs = objects.PBXFileReference;
  const mainGroupUuid = xcodeProject.getFirstProject().firstProject.mainGroup;
  const mainGroup = groups[mainGroupUuid];

  let groupUuid = null;
  for (const key of Object.keys(groups)) {
    if (isCommentKey(key)) continue;
    const g = groups[key];
    if (g && (unquote(g.name) === extensionName || unquote(g.path) === extensionName)) {
      groupUuid = key;
      break;
    }
  }
  if (!groupUuid) {
    groupUuid = xcodeProject.generateUuid();
    groups[groupUuid] = {
      isa: "PBXGroup",
      children: [],
      name: quote(extensionName),
      path: quote(extensionName),
      sourceTree: '"<group>"',
    };
    groups[`${groupUuid}${COMMENT_SUFFIX}`] = extensionName;
  }

  const group = groups[groupUuid];
  group.children = Array.isArray(group.children) ? group.children : [];

  if (mainGroup && Array.isArray(mainGroup.children)) {
    if (!mainGroup.children.some((c) => c.value === groupUuid)) {
      mainGroup.children.push({ value: groupUuid, comment: extensionName });
    }
  }

  const fileRefByName = new Map();
  for (const fileName of fileNames) {
    let existingUuid = null;
    for (const child of group.children) {
      const ref = fileRefs[child.value];
      if (ref && (unquote(ref.name) === fileName || unquote(ref.path) === fileName)) {
        existingUuid = child.value;
        break;
      }
    }
    if (!existingUuid) {
      const lastKnownFileType = fileName.endsWith(".swift")
        ? "sourcecode.swift"
        : fileName.endsWith(".entitlements")
          ? "text.plist.entitlements"
          : "text.plist.xml";
      existingUuid = xcodeProject.generateUuid();
      fileRefs[existingUuid] = {
        isa: "PBXFileReference",
        fileEncoding: 4,
        lastKnownFileType,
        name: quote(fileName),
        path: quote(fileName),
        sourceTree: '"<group>"',
      };
      fileRefs[`${existingUuid}${COMMENT_SUFFIX}`] = fileName;
      group.children.push({ value: existingUuid, comment: fileName });
    }
    fileRefByName.set(fileName, existingUuid);
  }

  return { groupUuid, fileRefByName };
}

function ensureFrameworkLinkedToTarget(xcodeProject, frameworksPhase, frameworkName) {
  const objects = xcodeProject.hash.project.objects;
  const fileRefs = objects.PBXFileReference;
  const sdkPath = `System/Library/Frameworks/${frameworkName}`;

  let fileRefUuid = null;
  for (const key of Object.keys(fileRefs)) {
    if (isCommentKey(key)) continue;
    const ref = fileRefs[key];
    if (ref && (unquote(ref.path) === sdkPath || unquote(ref.name) === frameworkName)) {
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
      if (!frameworksGroup.children.some((c) => c.value === fileRefUuid)) {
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

  let embedPhaseInfo = findBuildPhaseForTarget(
    xcodeProject,
    mainTarget,
    "PBXCopyFilesBuildPhase",
    (phase, entry) =>
      unquote(phase.name) === EMBED_EXTENSIONS_PHASE_NAME ||
      entry.comment === EMBED_EXTENSIONS_PHASE_NAME,
  );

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
 * @param {any} xcodeProject
 * @param {{
 *   mainBundleId?: string,
 *   extensionName?: string,
 *   deploymentTarget?: string,
 *   marketingVersion?: string,
 *   currentProjectVersion?: string,
 * }} [options]
 */
export function applyNseXcodeProject(
  xcodeProject,
  {
    mainBundleId,
    extensionName = NSE_EXTENSION_NAME,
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
    throw new Error("with-notification-service-extension: unable to locate main iOS application target");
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
    mainBundleId || readMainSetting("PRODUCT_BUNDLE_IDENTIFIER") || "com.terminalx.next.mobile",
  );
  const extensionBundleId = `${resolvedMainBundleId}.${NSE_BUNDLE_ID_SUFFIX}`;
  const effectiveDeploymentTarget = maxDeploymentTarget(
    deploymentTarget || readMainSetting("IPHONEOS_DEPLOYMENT_TARGET"),
    NSE_MIN_IOS_VERSION,
  );
  const swiftVersion = unquote(readMainSetting("SWIFT_VERSION") || "5.9");
  const resolvedMarketingVersion = unquote(
    marketingVersion || readMainSetting("MARKETING_VERSION") || "1.0",
  );
  const resolvedBuildVersion = unquote(
    currentProjectVersion || readMainSetting("CURRENT_PROJECT_VERSION") || "1",
  );

  const existingExt = findNativeTargetByName(xcodeProject, extensionName);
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

  const extConfigs = getBuildConfigsForTarget(xcodeProject, extensionTarget);
  for (const { config } of extConfigs) {
    config.buildSettings = config.buildSettings || {};
    const settings = config.buildSettings;
    settings.PRODUCT_BUNDLE_IDENTIFIER = quote(extensionBundleId);
    settings.PRODUCT_NAME = quote("$(TARGET_NAME)");
    settings.INFOPLIST_FILE = quote(`${extensionName}/Info.plist`);
    settings.CODE_SIGN_ENTITLEMENTS = quote(`${extensionName}/${extensionName}.entitlements`);
    settings.CODE_SIGN_STYLE = "Automatic";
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

    const inheritedTeam = readMainSetting("DEVELOPMENT_TEAM", config.name);
    if (inheritedTeam !== undefined) {
      settings.DEVELOPMENT_TEAM = inheritedTeam;
    }
  }

  const inheritedTeamAny = readMainSetting("DEVELOPMENT_TEAM");
  const rootProject = xcodeProject.getFirstProject().firstProject;
  rootProject.attributes = rootProject.attributes || {};
  rootProject.attributes.TargetAttributes = rootProject.attributes.TargetAttributes || {};
  const existingTargetAttrs = rootProject.attributes.TargetAttributes[extensionTargetUuid] || {};
  rootProject.attributes.TargetAttributes[extensionTargetUuid] = {
    ...existingTargetAttrs,
    ProvisioningStyle: "Automatic",
    ...(inheritedTeamAny ? { DevelopmentTeam: unquote(String(inheritedTeamAny)) } : {}),
  };

  const { fileRefByName } = ensureNsePbxGroup(xcodeProject, extensionName, [
    "Info.plist",
    `${extensionName}.entitlements`,
    ...NSE_SWIFT_FILES,
  ]);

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
  for (const swiftFile of NSE_SWIFT_FILES) {
    const fileRefUuid = fileRefByName.get(swiftFile);
    if (fileRefUuid) {
      ensureTargetBuildFile(xcodeProject, sourcesPhaseInfo.phase, fileRefUuid, swiftFile, "Sources");
    }
  }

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
  for (const frameworkName of NSE_FRAMEWORKS) {
    ensureFrameworkLinkedToTarget(xcodeProject, frameworksPhaseInfo.phase, frameworkName);
  }

  const resourcesPhaseInfo = findBuildPhaseForTarget(
    xcodeProject,
    extensionTarget,
    "PBXResourcesBuildPhase",
  );
  if (!resourcesPhaseInfo) {
    xcodeProject.addBuildPhase([], "PBXResourcesBuildPhase", "Resources", extensionTargetUuid);
  }

  mainApp.target.dependencies = Array.isArray(mainApp.target.dependencies)
    ? mainApp.target.dependencies
    : [];
  const hasDependency = mainApp.target.dependencies.some(
    (dep) => objects.PBXTargetDependency[dep.value]?.target === extensionTargetUuid,
  );
  if (!hasDependency) {
    xcodeProject.addTargetDependency(mainApp.uuid, [extensionTargetUuid]);
  }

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

export function withNotificationServiceExtension(config, options = {}) {
  const extensionName = options.extensionName || NSE_EXTENSION_NAME;
  const mainBundleId = options.mainBundleId || config.ios?.bundleIdentifier || "com.terminalx.next.mobile";
  const keychainAccessGroup = buildKeychainAccessGroup(mainBundleId);

  let next = withInfoPlist(config, (mod) => {
    mod.modResults = {
      ...mod.modResults,
      [KEYCHAIN_GROUP_INFO_KEY]: keychainAccessGroup,
    };
    return mod;
  });

  next = withEntitlementsPlist(next, (mod) => {
    const existing = Array.isArray(mod.modResults["keychain-access-groups"])
      ? mod.modResults["keychain-access-groups"]
      : [];
    if (!existing.includes(keychainAccessGroup)) {
      mod.modResults["keychain-access-groups"] = [...existing, keychainAccessGroup];
    }
    return mod;
  });

  next = withDangerousMod(next, [
    "ios",
    async (mod) => {
      materializeNseFiles({
        platformProjectRoot: mod.modRequest.platformProjectRoot,
        sourceDir: options.sourceDir || DEFAULT_NSE_SOURCE_DIR,
        extensionName,
        mainBundleId: mod.ios?.bundleIdentifier || mainBundleId,
      });
      return mod;
    },
  ]);

  return withXcodeProject(next, (mod) => {
    applyNseXcodeProject(mod.modResults, {
      mainBundleId: mod.ios?.bundleIdentifier || mainBundleId,
      extensionName,
      deploymentTarget: options.deploymentTarget,
      marketingVersion: mod.version,
      currentProjectVersion: mod.ios?.buildNumber,
    });
    return mod;
  });
}

export default withNotificationServiceExtension;
