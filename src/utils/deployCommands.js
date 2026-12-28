// : ! Synora 乂 Development !
// + Discord: its2yashpatel_
// + Community: https://dsc.gg/synoraxdev (Synora 乂 Development)
// + for any queries reach out Community or DM me.

import { REST, Routes } from 'discord.js';
import { readdirSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const col = {
    reset:  '\x1b[0m',
    bright: '\x1b[1m',
    purple: '\x1b[35m',
    white:  '\x1b[97m',
    gray:   '\x1b[90m',
    green:  '\x1b[92m',
    cyan:   '\x1b[96m',
    red:    '\x1b[91m',
};

const tag  = `${col.purple}${col.bright}  [SlashCmds]${col.reset}`;
const line = `${col.purple}${col.bright}  ─────────────────────────────────────${col.reset}`;

const IGNORED_EXPORTS = new Set([
    'makeTokenStore',
    'handleLinkModal',
    'handleLinkPromptButton',
    'runAutoquestForUser',
]);

export default async function deployCommands(token, clientId) {
    if (!token || !clientId) {
        console.log(`${tag} ${col.red}Missing TOKEN or CLIENT_ID — skipping slash command deploy.${col.reset}`);
        return;
    }

    const uniqueCommands = new Map();
    const commandFiles = readdirSync(join(__dirname, '../commands')).filter(f => f.endsWith('.js'));

    const addCommand = (file, key, cmd) => {
        if (!cmd?.data?.toJSON) return;
        const json = cmd.data.toJSON();
        if (!json?.name) return;

        if (uniqueCommands.has(json.name)) {
            console.log(
                `${tag} ${col.red}  ! Duplicate slash command "${json.name}" skipped (${file} -> ${key})${col.reset}`
            );
            return;
        }
        uniqueCommands.set(json.name, json);
    };

    for (const file of commandFiles) {
        const mod = await import(pathToFileURL(join(__dirname, '../commands', file)).href);
        if (mod.default?.data) {
            addCommand(file, 'default', mod.default);
        }
        for (const [key, val] of Object.entries(mod)) {
            if (key === 'default' || IGNORED_EXPORTS.has(key)) continue;
            addCommand(file, key, val);
        }
    }

    const commands = Array.from(uniqueCommands.values());

    console.log(line);
    console.log(`${tag} ${col.white}${col.bright}Registering slash commands...${col.reset}`);

    const rest = new REST({ version: '10' }).setToken(token);

    try {
        await rest.put(Routes.applicationCommands(clientId), { body: commands });
        console.log(`${tag} ${col.green}  ✓ ${col.white}${commands.length} command(s) registered: ${col.gray}${commands.map(c => c.name).join(', ')}${col.reset}`);
    } catch (err) {
        console.log(`${tag} ${col.red}  ✗ Failed to register commands: ${err.message}${col.reset}`);
    }

    console.log(line);
}

// : ! Synora 乂 Development !
// + Discord: its2yashpatel_
// + Community: https://dsc.gg/synoraxdev (Synora 乂 Development)
// + for any queries reach out Community or DM me.
