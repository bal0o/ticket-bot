const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { createDB } = require('../../utils/mysql');
const { STAFF_APPS_FLAG, readStaffAppsEnabled, syncPublicPanel } = require('../../utils/publicPanel');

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
			await db.set(STAFF_APPS_FLAG, enable);
		} catch (_) {
			return interaction.reply({
				content: 'Could not save the staff applications setting.',
				flags: MessageFlags.Ephemeral
			});
		}

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		const result = await syncPublicPanel(client, enable);
		const state = enable ? 'ENABLED' : 'DISABLED';
		if (!result.updated) {
			return interaction.editReply({
				content: `Staff applications are **${state}**, but the panel was not updated. ${result.error || ''}`.trim()
			});
		}

		return interaction.editReply({
			content: `Staff applications are **${state}**. The panel button was updated.`
		});
	}
};
