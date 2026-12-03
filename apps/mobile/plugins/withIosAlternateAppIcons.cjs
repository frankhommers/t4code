"use strict";

const fs = require("fs");
const path = require("path");
const { IOSConfig, withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const ALTERNATE_APP_ICONS = [
  { name: "AppIconBlack", source: "../../assets/prod/app-icon.icon" },
  { name: "AppIconNightly", source: "../../assets/nightly/app-icon.icon" },
  { name: "AppIconLight", source: "../../assets/light/app-icon.icon" },
];

function copyAlternateIconBundles(projectRoot, platformProjectRoot, projectName) {
  const targetDir = path.join(platformProjectRoot, projectName);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const icon of ALTERNATE_APP_ICONS) {
    const sourcePath = path.resolve(projectRoot, icon.source);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`withIosAlternateAppIcons: missing source icon bundle at ${sourcePath}`);
    }
    const destPath = path.join(targetDir, `${icon.name}.icon`);
    fs.rmSync(destPath, { recursive: true, force: true });
    fs.cpSync(sourcePath, destPath, { recursive: true });
  }
}

function wireAlternateIconProject(project, projectName) {
  for (const icon of ALTERNATE_APP_ICONS) {
    const filepath = `${projectName}/${icon.name}.icon`;
    if (!project.hasFile(filepath)) {
      IOSConfig.XcodeUtils.addResourceFileToGroup({
        filepath,
        groupName: projectName,
        project,
        isBuildFile: true,
      });
    }
  }

  const nativeTarget = IOSConfig.XcodeUtils.getApplicationNativeTarget({
    project,
    projectName,
  });
  const configs = IOSConfig.XcodeUtils.getBuildConfigurationsForListId(
    project,
    nativeTarget.target.buildConfigurationList,
  );
  const alternateNamesValue = `"${ALTERNATE_APP_ICONS.map((icon) => icon.name).join(" ")}"`;
  for (const [, config] of configs) {
    config.buildSettings.ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES = alternateNamesValue;
    config.buildSettings.ASSETCATALOG_COMPILER_INCLUDE_ALL_APPICON_ASSETS = "YES";
  }
}

function withIosAlternateAppIcons(config) {
  const withFiles = withDangerousMod(config, [
    "ios",
    (cfg) => {
      const projectName = cfg.modRequest.projectName;
      if (projectName) {
        copyAlternateIconBundles(
          cfg.modRequest.projectRoot,
          cfg.modRequest.platformProjectRoot,
          projectName,
        );
      }
      return cfg;
    },
  ]);

  return withXcodeProject(withFiles, (cfg) => {
    const projectName = cfg.modRequest.projectName;
    if (projectName) {
      wireAlternateIconProject(cfg.modResults, projectName);
    }
    return cfg;
  });
}

withIosAlternateAppIcons.ALTERNATE_APP_ICONS = ALTERNATE_APP_ICONS;
withIosAlternateAppIcons.copyAlternateIconBundles = copyAlternateIconBundles;
withIosAlternateAppIcons.wireAlternateIconProject = wireAlternateIconProject;

module.exports = withIosAlternateAppIcons;
