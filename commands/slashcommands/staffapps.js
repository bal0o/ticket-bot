const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { createDB } = require('../../utils/mysql');
const logger = require('../../utils/logger');
const { STAFF_APPS_FLAG, readStaffAppsEnabled, setStaffAppsEnabled, syncPublicPanel } = require('../../utils/publicPanel');

const db = createDB();

module.exports = {
	data: new SlashCommandBuilder()
		.setName('staffapps')
		.setDescription('Enable, disable, or check status of the Staff Application button.')
		.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
		.addSubcommand(sub =>
			sub
				.setName('enable')
				.setDescription('Enable the Staff Application button for users'))
		.addSubcommand(sub =>
			sub
				.setName('disable')
				.setDescription('Disable the Staff Application button for users'))
		.addSubcommand(sub =>
			sub
				.setName('status')
				.setDescription('Show whether the Staff Application button is currently enabled')),

	async execute(interaction, client) {
		const sub = interaction.options.getSubcommand();

		if (sub === 'status') {
			const enabled = await readStaffAppsEnabled(db);
			return interaction.reply({
				content: `Staff applications are currently **${enabled ? 'ENABLED' : 'DISABLED'}**.`,
				flags: MessageFlags.Ephemeral
			});
		}

		const enable = sub === 'enable';
		try {
			setStaffAppsEnabled(client, enable);
		} catch (_) {
			return interaction.reply({
				content: 'Could not save the staff applications setting.',
				flags: MessageFlags.Ephemeral
			});
		}
		try {
			await db.set(STAFF_APPS_FLAG, enable);
		} catch (_) {}

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		let result;
		try {
			result = await syncPublicPanel(client, enable, true);
		} catch (err) {
			result = { updated: 0, error: err.message || 'Could not update the panel.' };
		}
		const state = enable ? 'ENABLED' : 'DISABLED';
		logger.event('StaffApps', {
			enabled: enable,
			updated: result.updated,
			error: result.error || null,
			messageIds: result.messageIds || [],
			channelIds: result.channelIds || [],
			buttons: result.buttons || []
		});
		if (!result.updated) {
			const detail = enable ? 'The panel button was not added.' : 'The Staff Application button was not removed.';
			return interaction.editReply({
				content: `Staff applications are **${state}** in config, but the panel was not updated. ${detail} ${result.error || ''}`.trim()
			});
		}

		const changed = enable ? 'The Staff Application button was added.' : 'The Staff Application button was removed.';
		return interaction.editReply({
			content: `Staff applications are **${state}**. ${changed}`
		});
	}
};
