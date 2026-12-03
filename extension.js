// Run — one panel button, one command you configure.
// Left click: run it. Right click: a single row — icon, command text, edit toggle.
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// Empty icon = the system's own start-here symbol, with a generic fallback.
const DEFAULT_ICON_NAMES = ['start-here-symbolic', 'application-x-executable-symbolic'];
const SOUND_OK = 'complete';        // one crisp sound
const SOUND_FAIL = 'dialog-warning'; // two dull ones

const CONF_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'run']);
const CONF_FILE = GLib.build_filenamev([CONF_DIR, 'conf.json']);

function readConf() {
    const conf = {icon: '', command: ''};
    try {
        const [, bytes] = GLib.file_get_contents(CONF_FILE);
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        if (typeof parsed.icon === 'string')
            conf.icon = parsed.icon;
        if (typeof parsed.command === 'string')
            conf.command = parsed.command;
    } catch (e) {
        // no file yet, or not valid JSON: keep the defaults
    }
    return conf;
}

function writeConf(conf) {
    GLib.mkdir_with_parents(CONF_DIR, 0o755);
    GLib.file_set_contents(CONF_FILE, `${JSON.stringify(conf, null, 2)}\n`);
}

function iconFor(value) {
    const text = (value ?? '').trim();
    if (!text)
        return Gio.ThemedIcon.new_from_names(DEFAULT_ICON_NAMES);

    let path = text;
    if (path === '~' || path.startsWith('~/'))
        path = GLib.get_home_dir() + path.slice(1);

    if (path.includes('/')) {
        return GLib.file_test(path, GLib.FileTest.EXISTS)
            ? Gio.FileIcon.new(Gio.File.new_for_path(path))
            : Gio.ThemedIcon.new('image-missing');
    }
    return Gio.ThemedIcon.new(path);
}

// File chooser through the desktop portal: no Gtk in the shell process.
function pickIcon(callback) {
    const bus = Gio.DBus.session;
    const token = `run${Math.floor(Math.random() * 1e9)}`;
    const sender = bus.get_unique_name().replace(/^:/, '').replace(/\./g, '_');
    const requestPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;

    const id = bus.signal_subscribe(
        'org.freedesktop.portal.Desktop', 'org.freedesktop.portal.Request', 'Response',
        requestPath, null, Gio.DBusSignalFlags.NONE,
        (conn, from, path, iface, signal, params) => {
            bus.signal_unsubscribe(id);
            const [response, results] = params.recursiveUnpack();
            const uri = response === 0 ? (results.uris ?? [])[0] : null;
            if (!uri)
                return;
            const file = Gio.File.new_for_uri(uri);
            if (file.get_path())
                callback(file.get_path());
        });

    bus.call(
        'org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop',
        'org.freedesktop.portal.FileChooser', 'OpenFile',
        new GLib.Variant('(ssa{sv})', ['', 'Pick an icon', {
            handle_token: new GLib.Variant('s', token),
            filters: new GLib.Variant('a(sa(us))', [
                ['Images', [[0, '*.svg'], [0, '*.png'], [0, '*.jpg'], [0, '*.jpeg']]],
            ]),
        }]),
        null, Gio.DBusCallFlags.NONE, -1, null,
        (conn, res) => {
            try {
                conn.call_finish(res);
            } catch (e) {
                bus.signal_unsubscribe(id);
            }
        });
}

let _soundProg;
function playEvent(event) {
    _soundProg ??= GLib.find_program_in_path('canberra-gtk-play');
    if (!_soundProg || !event)
        return;
    try {
        Gio.Subprocess.new([_soundProg, '-i', event], Gio.SubprocessFlags.NONE);
    } catch (e) {
        // no sound device, no theme: stay quiet
    }
}

const Indicator = GObject.registerClass(
class RunIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Run', true);
        this._conf = readConf();
        this._editing = false;
        this._timeouts = new Set();

        this._panelIcon = new St.Icon({
            style_class: 'system-status-icon',
            gicon: iconFor(this._conf.icon),
        });
        this.add_child(this._panelIcon);

        // Own popup: dontCreateMenu gives us a dummy, so left click stays ours.
        this._popup = new PopupMenu.PopupMenu(this, 0.0, St.Side.TOP);
        Main.uiGroup.add_child(this._popup.actor);
        this._popup.actor.hide();
        this._menuManager = new PopupMenu.PopupMenuManager(this);
        this._menuManager.addMenu(this._popup);
        this._popup.connect('open-state-changed', (menu, open) => {
            if (!open)
                this._edit(false);
        });
        this._buildMenu();

        // captured-event, not button-press-event: GNOME 45-49 override
        // vfunc_event on the panel button without chaining.
        this.connect('captured-event', (actor, event) => {
            if (event.type() !== Clutter.EventType.BUTTON_PRESS)
                return Clutter.EVENT_PROPAGATE;

            const button = event.get_button();
            if (this._popup.isOpen)
                this._popup.close();

            if (button === 1) {
                this._run();
                return Clutter.EVENT_STOP;
            }
            if (button === 3) {
                this._popup.open();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _buildMenu() {
        this._popup.removeAll();
        this._editing = false;

        // One row = one St.Entry. St.Entry has primary-icon and
        // secondary-icon, both clickable on their own.
        const item = new PopupMenu.PopupBaseMenuItem({activate: false});

        this._primaryIcon = new St.Icon({gicon: iconFor(this._conf.icon), icon_size: 20});
        this._editIcon = new St.Icon({
            gicon: Gio.ThemedIcon.new('document-edit-symbolic'),
            icon_size: 16,
        });

        this._entry = new St.Entry({
            text: this._conf.command,
            can_focus: true,
            x_expand: true,
            primary_icon: this._primaryIcon,
            secondary_icon: this._editIcon,
            style: 'max-width: 26em;',
        });
        this._entry.clutter_text.editable = false;
        this._entry.clutter_text.connect('activate', () => this._edit(false));

        this._entry.connect('primary-icon-clicked', () => {
            this._popup.close();
            pickIcon(path => {
                this._conf.icon = path;
                writeConf(this._conf);
                this._panelIcon.gicon = iconFor(path);
                this._primaryIcon.gicon = iconFor(path);
            });
        });
        this._entry.connect('secondary-icon-clicked', () => this._edit());

        item.add_child(this._entry);
        this._popup.addMenuItem(item);
    }

    _edit(editing = !this._editing) {
        if (!this._entry)
            return;
        this._editing = editing;
        this._entry.clutter_text.editable = editing;
        this._editIcon.gicon = Gio.ThemedIcon.new(
            editing ? 'object-select-symbolic' : 'document-edit-symbolic');

        if (editing) {
            this._entry.clutter_text.grab_key_focus();
            this._entry.clutter_text.set_cursor_position(-1);
            return;
        }

        const text = this._entry.get_text().trim();
        if (text === this._conf.command)
            return;
        this._conf.command = text;
        writeConf(this._conf);
    }

    _run() {
        const command = this._conf.command.trim();
        if (!command) {
            this._beep(false);
            return;
        }

        let child;
        try {
            const launcher = Gio.SubprocessLauncher.new(Gio.SubprocessFlags.NONE);
            launcher.set_cwd(GLib.get_home_dir());
            child = launcher.spawnv(['/bin/sh', '-c', command]);
        } catch (e) {
            this._beep(false);
            return;
        }

        child.wait_async(null, (proc, res) => {
            let ok = false;
            try {
                proc.wait_finish(res);
                ok = proc.get_if_exited() && proc.get_exit_status() === 0;
            } catch (e) {
                ok = false;
            }
            this._beep(ok);
        });
    }

    _beep(ok) {
        playEvent(ok ? SOUND_OK : SOUND_FAIL);
        if (ok)
            return;

        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._timeouts.delete(id);
            playEvent(SOUND_FAIL);
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    destroy() {
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();

        if (this._menuManager && this._popup)
            this._menuManager.removeMenu(this._popup);
        this._popup?.destroy();
        this._menuManager = this._popup = null;
        super.destroy();
    }
});

export default class RunExtension extends Extension {
    enable() {
        if (!GLib.file_test(CONF_FILE, GLib.FileTest.EXISTS))
            writeConf({icon: '', command: ''});
        this._indicator = new Indicator();
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
