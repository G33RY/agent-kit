// OpenCode's global config directory for this session, in OpenCode's own order (checked on 2.6.6):
// OPENCODE_CONFIG_DIR replaces it, else $XDG_CONFIG_HOME/opencode, else ~/.config/opencode.
import os from 'node:os'
import path from 'node:path'

export function opencodeConfigDir(env = process.env, home = os.homedir()) {
	return env.OPENCODE_CONFIG_DIR?.trim() || path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config'), 'opencode')
}
