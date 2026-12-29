import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { opencodeConfigDir } from '../bin/opencode-config.mjs'

// OpenCode 2.6.6 reads its global config from OPENCODE_CONFIG_DIR when set (instead of the
// home config, even with XDG_CONFIG_HOME set), else $XDG_CONFIG_HOME/opencode, else ~/.config/opencode.
test("the kit finds OpenCode's config directory in OpenCode's own order", () => {
	assert.equal(opencodeConfigDir({ OPENCODE_CONFIG_DIR: '/s/oc', XDG_CONFIG_HOME: '/s/xdg' }), '/s/oc')
	assert.equal(opencodeConfigDir({ XDG_CONFIG_HOME: '/s/xdg' }), '/s/xdg/opencode')
	assert.equal(opencodeConfigDir({ XDG_CONFIG_HOME: '  ', OPENCODE_CONFIG_DIR: '' }), path.join(os.homedir(), '.config', 'opencode'))
	assert.equal(opencodeConfigDir({}), path.join(os.homedir(), '.config', 'opencode'))
})
