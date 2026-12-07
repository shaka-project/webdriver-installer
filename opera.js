/*! @license
 * WebDriver Installer
 * Copyright 2022 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const {WebDriverInstallerBase} = require('./base.js');
const {InstallerUtils} = require('./utils.js');

const fetch = require('node-fetch');
const os = require('os');
const path = require('path');

// The release list is small, but don't let a stalled connection block us.
const FETCH_TIMEOUT_MS = 60 * 1000;

class OperaWebDriverInstaller extends WebDriverInstallerBase {
  getBrowserName() {
    return 'Opera';
  }

  getDriverName() {
    return 'operadriver';
  }

  /**
   * Get installed Opera browser version.
   * Handles macOS, Linux (including Snap), and Windows.
   */
  async getInstalledBrowserVersion() {
    if (os.platform() === 'darwin') {
      return await this.getMacAppVersion();
    }

    if (os.platform() === 'linux') {
      // Try Snap installation first
      let version = await InstallerUtils.getCommandOutputOrNullIfMissing(
        ['/snap/bin/opera', '--version']
      );
      if (!version) {
        // Fallback to PATH
        version = await InstallerUtils.getCommandOutputOrNullIfMissing(
          ['opera', '--version']
        );
      }
      // return only version number
      return version ? version.trim().split(' ')[0] : null;
    }

    if (os.platform() === 'win32') {
      // Try standard paths
      const possiblePaths = [
        'C:\\Program Files\\Opera\\opera.exe',
        'C:\\Program Files (x86)\\Opera\\opera.exe',
        'C:\\Users\\' + os.userInfo().username + '\\AppData\\Local\\Programs\\Opera\\opera.exe',
      ];

      for (const exePath of possiblePaths) {
        const version = await InstallerUtils.getWindowsExeVersion(exePath);
        if (version) {
          return version;
        }
      }

      // Fallback to PATH
      return await InstallerUtils.getWindowsExeVersion('opera.exe');
    }

    throw new Error(`Unsupported platform: ${os.platform()}`);
  }

  /**
   * Get installed OperaDriver version from output directory.
   */
  async getInstalledDriverVersion(outputDirectory) {
    let outputPath = path.join(outputDirectory, this.getDriverName());
    if (os.platform() === 'win32') {
      outputPath += '.exe';
    }

    const output = await InstallerUtils.getCommandOutputOrNullIfMissing(
      [outputPath, '--version']
    );
    // Example: "operadriver 114.0.5735.90 (...)"
    return output ? output.trim().split(' ')[1] : null;
  }

  /**
   * Read the version from the app bundle's Info.plist.
   *
   * The typical "InstallerUtils.getMacAppVersion" asks the app itself through
   * osascript, which launches Opera if it isn't running, and fails without
   * explanation on some machines (seen on GitHub's macOS runners).  Reading
   * the bundle's metadata needs neither.
   *
   * @return {!Promise<?string>}
   */
  async getMacAppVersion() {
    const appPaths = [
      '/Applications/Opera.app',
      path.join(os.homedir(), 'Applications', 'Opera.app'),
    ];

    for (const appPath of appPaths) {
      const plist = path.join(appPath, 'Contents', 'Info.plist');
      if (!(await InstallerUtils.fileExists(plist))) {
        continue;
      }

      // Example: "141.0.6089.55"
      const version = await InstallerUtils.getCommandOutputOrNullIfMissing([
        '/usr/libexec/PlistBuddy', '-c', 'Print :CFBundleVersion', plist,
      ]);
      if (version && version.trim()) {
        return version.trim();
      }
    }

    return null;
  }

  /**
   * OperaDriver is versioned after Chromium, not after Opera, and each driver
   * only accepts the Opera release it was built for.  The release notes say
   * which one that is, like "OperaDriver binaries for Opera one 141", so pick
   * the newest release for the installed major version.
   *
   * If the release list can't be read, or no release names this version (for
   * example, if Opera was released before its driver), fall back to the
   * latest release.
   *
   * @param {string} browserVersion
   * @return {!Promise<string>}
   */
  async getBestDriverVersion(browserVersion) {
    const majorVersion = parseInt(browserVersion.split('.')[0], 10);

    try {
      const tag = await this.findDriverTagForOperaVersion(majorVersion);
      if (tag) {
        return tag.replace(/^v\.?/, '');
      }
    } catch (error) {
      // Rate limits or network trouble on the GitHub API.  Fall through.
    }

    const tag = await InstallerUtils.fetchLatestGitHubTag(
      'operasoftware/operachromiumdriver'
    );

    // tag example: "v.114.0.5735.90"
    return tag.replace(/^v\.?/, '');
  }

  /**
   * Find the tag of the newest OperaDriver release made for this major
   * version of Opera.
   *
   * @param {number} majorVersion
   * @return {!Promise<?string>}
   */
  async findDriverTagForOperaVersion(majorVersion) {
    const headers = {'Accept': 'application/vnd.github+json'};
    // Unauthenticated requests are limited to 60 an hour per IP, which shared
    // CI machines can run out of.
    if (process.env.GITHUB_TOKEN) {
      headers['Authorization'] = 'Bearer ' + process.env.GITHUB_TOKEN;
    }

    const url = 'https://api.github.com/repos/operasoftware/' +
        'operachromiumdriver/releases?per_page=30';
    const response = await fetch(url, {headers, timeout: FETCH_TIMEOUT_MS});
    if (!response.ok) {
      return null;
    }

    // Releases are listed newest first.
    const releases = await response.json();
    for (const release of releases) {
      if (release.draft || release.prerelease) {
        continue;
      }
      // Example: "OperaDriver binaries for [Opera Stable 135](...)"
      const match = /\bOpera\s+(?:[A-Za-z]+\s+)?(\d+)\b/.exec(
          release.body || '');
      if (match && parseInt(match[1], 10) == majorVersion) {
        return release.tag_name;
      }
    }

    return null;
  }

  /**
   * Install the OperaDriver binary for the current platform.
   */
  async install(driverVersion, outputDirectory) {
    let platform;
    let binaryName = 'operadriver';

    if (os.platform() === 'linux') {
      platform = 'linux64';
    } else if (os.platform() === 'darwin') {
      platform = 'mac64';
    } else if (os.platform() === 'win32') {
      platform = 'win64';
      binaryName += '.exe';
    } else {
      throw new Error(`Unsupported platform: ${os.platform()}`);
    }

    const archiveUrl =
      `https://github.com/operasoftware/operachromiumdriver/releases/download/` +
      `v.${driverVersion}/operadriver_${platform}.zip`;

    // IMPORTANT: operadriver is inside a folder in the zip
    const nameInArchive = `operadriver_${platform}/${binaryName}`;

    let outputName = this.getDriverName();
    if (os.platform() === 'win32') {
      outputName += '.exe';
    }

    // Install binary from network archive
    return InstallerUtils.installBinary(
      archiveUrl,
      nameInArchive,
      outputName,
      outputDirectory,
      /* isZip */ true
    );
  }
}

module.exports = {OperaWebDriverInstaller};
