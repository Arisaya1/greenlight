import axios from 'axios'
import electron from 'electron'
import { compare, validate } from 'compare-versions'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// Auto updater for this fork.
//
// On startup it asks GitHub for the fork's releases, works out which one has the highest version
// number, and if that is newer than the running app it asks the user whether to update.
//
//   Windows (installed with the setup .exe)  -> download the new Setup .exe, run it, quit Greenlight
//   Flatpak                                   -> download the .flatpak bundle, hand it to the
//                                                software centre (and put the install command on
//                                                the clipboard in case there is none)
//   Linux .deb / macOS .dmg                   -> download it and open it with the system installer
//   Anything else (portable zip, AppImage,    -> open the release page on GitHub
//   no matching file, download failed)
//
// Originally based on https://github.com/ankurk91/electron-update-notifier (credits to @ankurk91).

export const UPDATE_REPOSITORY = 'Arisaya1/greenlight'

interface Options {
    repository?: string;
    token?: string;
    debug?: boolean;
    silent?: boolean;
    prereleases?: boolean;
}

interface GithubReleaseAsset {
    name: string;
    size: number;
    browser_download_url: string;
    digest?: string | null; // "sha256:<hex>" on newer releases
}

interface GithubReleaseObject {
    tag_name: string;
    name: string | null;
    body: string | null;
    html_url: string;
    draft: boolean;
    prerelease: boolean;
    assets: GithubReleaseAsset[];
}

interface Logger {
    log: (...args: any[]) => void;
}

type InstallKind = 'nsis' | 'win-portable' | 'flatpak' | 'appimage' | 'deb' | 'mac' | 'unknown'

export const defaultOptions: Options = {
    debug: false, // force run in development
    silent: true,
    // The fork publishes its builds as pre-releases, so they are included by default.
    prereleases: true,
}

let updateInProgress = false

export function setUpdateNotification(options: Options = defaultOptions, logger: Logger) {
    const withDefaults = { ...defaultOptions, ...options }

    if (electron.app.isReady()) {
        checkForUpdates(withDefaults, logger)
    } else {
        electron.app.on('ready', () => {
            checkForUpdates(withDefaults, logger)
        })
    }
}

/** Pull "2.4.3" (or "2.4.3-beta.1") out of tags like "v2.4.3" or "hdr-test-2.4.3". */
export function versionFromTag(tag: string): string | null {
    const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(tag)
    if (!match || !validate(match[1])) return null
    return match[1]
}

/** Highest-versioned published release; prereleases only when allowed. */
export function pickLatestRelease(releases: GithubReleaseObject[], prereleases: boolean): { release: GithubReleaseObject, version: string } | null {
    let best: { release: GithubReleaseObject, version: string } | null = null

    for (const release of releases) {
        if (release.draft) continue
        if (release.prerelease && !prereleases) continue

        const version = versionFromTag(release.tag_name)
        if (!version) continue

        if (!best || compare(version, best.version, '>')) {
            best = { release, version }
        }
    }

    return best
}

export async function checkForUpdates({ repository, token, debug, silent, prereleases }: Options = defaultOptions, logger: Logger) {
    logger.log('updater', __filename + '[checkForUpdates()] Running updater...', electron.app.isPackaged, debug)
    if (!electron.app.isPackaged && !debug) {
        logger.log('updater', __filename + '[checkForUpdates()] Not checking for updates because app is not packaged.')
        return
    }

    repository = repository || UPDATE_REPOSITORY

    let latest: { release: GithubReleaseObject, version: string } | null = null

    try {
        const url = `https://api.github.com/repos/${repository}/releases?per_page=30`
        logger.log('updater', __filename + '[checkForUpdates()] Checking for updates on GitHub:', url)
        const { data: releases } = await axios.get<GithubReleaseObject[]>(url, {
            timeout: 15000,
            headers: {
                Accept: 'application/vnd.github+json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
        })

        latest = pickLatestRelease(releases, prereleases ?? true)

    } catch (error) {
        logger.log('updater', __filename + '[checkForUpdates()] Error while checking for updates:', error)

        if (!silent) {
            showDialog('Unable to check for updates at this moment. Try again later.', 'error')
        }
        return
    }

    const currentVersion = electron.app.getVersion()

    if (latest && compare(latest.version, currentVersion, '>')) {
        logger.log('updater', __filename + '[checkForUpdates()] New version found:', latest.release.tag_name, '(' + latest.version + ')')
        await promptForUpdate(latest.release, latest.version, logger)
    } else {
        logger.log('updater', __filename + '[checkForUpdates()] Application is newest version. Current version:', currentVersion, 'Newest version:', latest?.version)
        if (!silent) {
            showDialog(`You are already running the latest version (${currentVersion}).`)
        }
    }
}

/** How this copy of Greenlight was installed, which decides how it can be updated. */
export function detectInstallKind(): InstallKind {
    switch (process.platform) {
        case 'win32': {
            // The NSIS installer leaves "Uninstall Greenlight.exe" next to the app; the portable
            // zip does not.
            try {
                const files = fs.readdirSync(path.dirname(process.execPath))
                return files.some(file => /^uninstall .*\.exe$/i.test(file)) ? 'nsis' : 'win-portable'
            } catch {
                return 'win-portable'
            }
        }
        case 'linux':
            if (process.env.FLATPAK_ID || fs.existsSync('/.flatpak-info')) return 'flatpak'
            if (process.env.APPIMAGE) return 'appimage'
            if (process.execPath.startsWith('/opt/')) return 'deb'
            return 'unknown'
        case 'darwin':
            return 'mac'
        default:
            return 'unknown'
    }
}

/** The release file that matches this install, or null when we can only send the user to GitHub. */
export function pickAsset(assets: GithubReleaseAsset[], kind: InstallKind): GithubReleaseAsset | null {
    const find = (test: (name: string) => boolean) => assets.find(asset => test(asset.name.toLowerCase())) || null

    switch (kind) {
        case 'nsis':
            return find(name => name.endsWith('.exe') && name.includes('setup'))
        case 'flatpak':
            return find(name => name.endsWith('.flatpak'))
        case 'deb': {
            const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
            return find(name => name.endsWith('.deb') && name.includes(arch)) || find(name => name.endsWith('.deb'))
        }
        case 'mac':
            return find(name => name.endsWith('.dmg'))
        default:
            // Portable zip and AppImage: there is no installer to run, so the release page is the
            // honest answer.
            return null
    }
}

async function promptForUpdate(release: GithubReleaseObject, version: string, logger: Logger) {
    if (updateInProgress) return

    const kind = detectInstallKind()
    const asset = pickAsset(release.assets || [], kind)
    logger.log('updater', __filename + '[promptForUpdate()] Install kind:', kind, 'asset:', asset?.name)

    let notes = (release.body || '').trim()
    if (notes.length > 1500) notes = notes.substring(0, 1500).trimEnd() + '\n…'

    const buttons = asset
        ? ['Update now', 'Open release page', 'Later']
        : ['Open release page', 'Later']

    const { response } = await electron.dialog.showMessageBox({
        title: 'Greenlight update',
        type: 'info',
        message: `Greenlight ${version} is available. Do you want to update?`,
        detail: [
            `Installed version: ${electron.app.getVersion()}`,
            `New version: ${version} (${release.name || release.tag_name})`,
            asset ? '' : '\nThis copy of Greenlight can\'t update itself, so the release page will open in your browser.',
            notes ? `\n${notes}` : '',
        ].join('\n').trim(),
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        noLink: true,
    })

    const choice = buttons[response]
    if (choice === 'Open release page') {
        await openReleasePage(release)
        return
    }
    if (choice !== 'Update now' || !asset) return

    updateInProgress = true
    try {
        const file = await downloadAsset(asset, kind, logger)
        await runInstaller(file, kind, release, logger)
    } catch (error) {
        logger.log('updater', __filename + '[promptForUpdate()] Update failed:', error)
        await electron.dialog.showMessageBox({
            title: 'Greenlight update',
            type: 'warning',
            message: 'The update couldn\'t be downloaded.',
            detail: `${(error as Error)?.message || error}\n\nThe release page will open so you can download it yourself.`,
            buttons: ['OK'],
            noLink: true,
        })
        await openReleasePage(release)
    } finally {
        updateInProgress = false
        setProgress(-1)
    }
}

function downloadDirectory(kind: InstallKind): string {
    // Inside a Flatpak, /tmp is private to the sandbox, so the software centre on the host can't
    // see a file there. The app's cache dir (~/.var/app/<id>/cache) is visible from the host.
    const base = kind === 'flatpak'
        ? (process.env.XDG_CACHE_HOME || electron.app.getPath('userData'))
        : electron.app.getPath('temp')
    return path.join(base, 'greenlight-update')
}

async function downloadAsset(asset: GithubReleaseAsset, kind: InstallKind, logger: Logger): Promise<string> {
    const dir = downloadDirectory(kind)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })

    const fileName = path.basename(asset.name).replace(/[^\w.-]/g, '_')
    const target = path.join(dir, fileName)
    const partial = target + '.part'

    logger.log('updater', __filename + '[downloadAsset()] Downloading', asset.browser_download_url, 'to', target)

    const res = await axios.get(asset.browser_download_url, {
        responseType: 'stream',
        timeout: 30000,
        headers: { Accept: 'application/octet-stream' },
    })

    const total = Number(res.headers['content-length']) || asset.size || 0
    const hash = crypto.createHash('sha256')
    let received = 0

    await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(partial)
        res.data.on('data', (chunk: Buffer) => {
            received += chunk.length
            hash.update(chunk)
            if (total > 0) setProgress(received / total)
        })
        res.data.on('error', reject)
        out.on('error', reject)
        out.on('finish', () => resolve())
        res.data.pipe(out)
    })

    if (asset.size && received !== asset.size) {
        throw new Error(`Download was incomplete (${received} of ${asset.size} bytes).`)
    }

    if (asset.digest && asset.digest.startsWith('sha256:')) {
        const expected = asset.digest.substring('sha256:'.length).toLowerCase()
        const actual = hash.digest('hex')
        if (actual !== expected) {
            throw new Error('The downloaded file failed its checksum check.')
        }
    }

    fs.renameSync(partial, target)
    logger.log('updater', __filename + '[downloadAsset()] Download complete:', target, received, 'bytes')
    return target
}

async function runInstaller(file: string, kind: InstallKind, release: GithubReleaseObject, logger: Logger) {
    if (kind === 'flatpak') {
        await installFlatpak(file, release, logger)
        return
    }

    if (kind === 'nsis') {
        await electron.dialog.showMessageBox({
            title: 'Greenlight update',
            type: 'info',
            message: 'The update has been downloaded.',
            detail: 'Greenlight will close and the installer will start. Follow the installer as usual.',
            buttons: ['Install'],
            noLink: true,
        })
    }

    // openPath goes through the shell (ShellExecute on Windows), so the installer's UAC prompt
    // works; a plain spawn() can't elevate.
    const error = await electron.shell.openPath(file)
    if (error) throw new Error(`Couldn't start the installer: ${error}`)

    logger.log('updater', __filename + '[runInstaller()] Installer started:', file)

    if (kind === 'nsis') {
        // The installer replaces files in the install dir, so get out of its way.
        setTimeout(() => electron.app.quit(), 1500)
    }
}

/** --user or --system, matching where the running copy is installed. */
function flatpakScope(): string {
    try {
        const info = fs.readFileSync('/.flatpak-info', 'utf8')
        const appPath = /^app-path=(.*)$/m.exec(info)?.[1] || ''
        return appPath.includes('/.local/share/flatpak/') ? '--user' : '--system'
    } catch {
        return '--user'
    }
}

async function installFlatpak(file: string, release: GithubReleaseObject, logger: Logger) {
    // A Flatpak can't reinstall itself from inside its sandbox (that would need access to the
    // host's flatpak, which is a sandbox escape). Instead, hand the downloaded bundle to the host:
    // the software centre (GNOME Software, Discover) opens .flatpak bundles, and the equivalent
    // terminal command goes on the clipboard for desktops without one.
    const command = `flatpak install ${flatpakScope()} --reinstall -y "${file}"`
    electron.clipboard.writeText(command)

    const { response } = await electron.dialog.showMessageBox({
        title: 'Greenlight update',
        type: 'info',
        message: 'The update has been downloaded.',
        detail: [
            'Open it with your software centre to install it, then restart Greenlight.',
            '',
            'Or run this in a terminal (it\'s already on your clipboard):',
            command,
        ].join('\n'),
        buttons: ['Open installer', 'Close'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
    })
    if (response !== 0) return

    const error = await electron.shell.openPath(file)
    if (error) {
        logger.log('updater', __filename + '[installFlatpak()] Could not open bundle:', error)
        await electron.dialog.showMessageBox({
            title: 'Greenlight update',
            type: 'warning',
            message: 'No app was found to open the Flatpak bundle.',
            detail: `Run this in a terminal instead (it's on your clipboard):\n${command}\n\nThe release page will also open.`,
            buttons: ['OK'],
            noLink: true,
        })
        await openReleasePage(release)
    }
}

async function openReleasePage(release: GithubReleaseObject) {
    await electron.shell.openExternal(release.html_url)
}

function setProgress(value: number) {
    for (const window of electron.BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.setProgressBar(value)
    }
}

const showDialog = (detail: string, type: 'info' | 'error' = 'info') => {
    electron.dialog.showMessageBox({
        title: 'Greenlight',
        message: 'Update Checker',
        buttons: ['Close'],
        defaultId: 0,
        cancelId: 0,
        type,
        detail,
    })
}
