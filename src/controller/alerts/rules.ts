export type Severity = "critical" | "warning" | "info";

export type RuleId =
	| "host_offline"
	| "host_cpu"
	| "host_memory"
	| "disk_full"
	| "disk_filling"
	| "raid_degraded"
	| "raid_rebuilding"
	| "raid_check_mismatch"
	| "nvme_health"
	| "drive_selftest"
	| "ups_on_battery"
	| "ups_low_battery"
	| "ups_unreachable"
	| "nvme_wear"
	| "nvme_unavailable"
	| "container_unhealthy"
	| "container_restarting"
	| "container_failed"
	| "container_memory"
	| "backup_failed"
	| "deploy_failed"
	| "run_failed"
	| "update_available"
	| "controller_update"
	| "firewall_reverted"
	| "system_updates"
	| "system_reboot";

export interface RuleDefinition {
	id: RuleId;
	label: string;
	help: string;
	severity: Severity;
	/** Percent, or days for a rule whose unit says so, when the rule has one. */
	threshold: number | null;
	/** What the threshold counts. Percent unless set. */
	unit?: "days";
	/** How long the condition must hold, null for rules that fire on an event. */
	minutes: number | null;
	/** Off until turned on, for rules most hosts would trip all the time. */
	off?: boolean;
}

export const RULES: RuleDefinition[] = [
	{ id: "host_offline", label: "Host offline", help: "The agent has not been connected for this long.", severity: "critical", threshold: null, minutes: 2 },
	{ id: "host_cpu", label: "Host CPU high", help: "Share of all cores in use.", severity: "warning", threshold: 90, minutes: 10 },
	{ id: "host_memory", label: "Host memory high", help: "Memory in use, without the page cache.", severity: "warning", threshold: 90, minutes: 10 },
	{ id: "disk_full", label: "Filesystem almost full", help: "Space used on any filesystem of a host.", severity: "warning", threshold: 90, minutes: 0 },
	{
		id: "disk_filling",
		label: "Filesystem fills up soon",
		help: "At the growth of the last week it runs out of space within this many days. Needs a day of history.",
		severity: "warning",
		threshold: 7,
		unit: "days",
		minutes: 0,
	},
	{ id: "raid_degraded", label: "Software RAID degraded", help: "A Linux MD array is missing a member.", severity: "critical", threshold: null, minutes: 0 },
	{
		id: "raid_rebuilding",
		label: "Software RAID rebuilding",
		help: "A Linux MD array is rebuilding onto a new or spare disk. Resolves when the rebuild ends. A new RAID 5 or 6 array also starts this way.",
		severity: "info",
		threshold: null,
		minutes: 0,
	},
	{
		id: "raid_check_mismatch",
		label: "Software RAID check found mismatches",
		help: "The last check of a Linux MD array found blocks whose copies or parity do not match. Resolves when a later check finds none.",
		severity: "warning",
		threshold: null,
		minutes: 0,
	},
	{
		id: "nvme_health",
		label: "Drive health",
		help: "SMART failure; on NVMe a critical warning, low spare or media errors; on SATA and SAS pending or uncorrectable sectors.",
		severity: "critical",
		threshold: null,
		minutes: 0,
	},
	{
		id: "drive_selftest",
		label: "Drive self-test failed",
		help: "The newest SMART self-test of a drive found a fault. Replace the drive. Resolves when a later test passes.",
		severity: "critical",
		threshold: null,
		minutes: 0,
	},
	{
		id: "ups_on_battery",
		label: "UPS on battery",
		help: "The power went out and a UPS runs on its battery.",
		severity: "warning",
		threshold: null,
		minutes: 0,
	},
	{
		id: "ups_low_battery",
		label: "UPS battery low",
		help: "A UPS on battery reports a low battery, or its NUT server forces a shutdown. Hosts it powers shut down at their own limits.",
		severity: "critical",
		threshold: null,
		minutes: 0,
	},
	{
		id: "ups_unreachable",
		label: "UPS cannot be read",
		help: "The controller, or a host that the UPS powers, cannot read the UPS from its NUT server. A host that cannot read it cannot shut down on time.",
		severity: "warning",
		threshold: null,
		minutes: 2,
	},
	{ id: "nvme_wear", label: "SSD life used", help: "The drive has used this share of its rated endurance.", severity: "warning", threshold: 90, minutes: 0 },
	{
		id: "nvme_unavailable",
		label: "Drive health unavailable",
		help: "The agent cannot read SMART data from one or more drives.",
		severity: "warning",
		threshold: null,
		minutes: 0,
	},
	{ id: "container_unhealthy", label: "Container unhealthy", help: "Its healthcheck fails.", severity: "critical", threshold: null, minutes: 2 },
	{ id: "container_restarting", label: "Container restarting", help: "It keeps crashing and restarting.", severity: "critical", threshold: null, minutes: 1 },
	{
		id: "container_failed",
		label: "Container crashed",
		help: "A container of a deployed stack exited with an error and stays down.",
		severity: "critical",
		threshold: null,
		minutes: 1,
	},
	{
		id: "container_memory",
		label: "Container near its memory limit",
		help: "Only containers with a memory limit.",
		severity: "warning",
		threshold: 95,
		minutes: 5,
	},
	{
		id: "backup_failed",
		label: "Backup failed",
		help: "Scheduled and manual backups of stacks and shares.",
		severity: "critical",
		threshold: null,
		minutes: null,
	},
	{
		id: "deploy_failed",
		label: "Deploy or update failed",
		help: "Including updates that were rolled back.",
		severity: "critical",
		threshold: null,
		minutes: null,
	},
	{
		id: "run_failed",
		label: "Scheduled run failed",
		help: "A service run on its schedule or by hand exited with an error, ran past its time limit or could not start.",
		severity: "critical",
		threshold: null,
		minutes: null,
	},
	{
		id: "update_available",
		label: "Image update available",
		help: "Once for each new version a service is offered.",
		severity: "info",
		threshold: null,
		minutes: null,
	},
	{
		id: "controller_update",
		label: "RabbitHop update available",
		help: "Once for each new release of the controller.",
		severity: "info",
		threshold: null,
		minutes: null,
	},
	{
		id: "firewall_reverted",
		label: "Firewall rules undone",
		help: "New rules were not kept in time and went back.",
		severity: "warning",
		threshold: null,
		minutes: null,
	},
	{
		id: "system_updates",
		label: "System updates waiting",
		help: "Operating system packages could be upgraded for this long. Security updates are named on apt hosts.",
		severity: "info",
		threshold: null,
		minutes: 1440,
		off: true,
	},
	{
		id: "system_reboot",
		label: "Reboot needed",
		help: "Installed updates, such as a new kernel, take effect only after the host restarts.",
		severity: "warning",
		threshold: null,
		minutes: 60,
		off: true,
	},
];

export const RULE = Object.fromEntries(RULES.map((r) => [r.id, r])) as Record<RuleId, RuleDefinition>;

export function isRuleId(value: string): value is RuleId {
	return Object.hasOwn(RULE, value);
}

export interface RuleSetting {
	enabled: boolean;
	threshold: number | null;
	minutes: number | null;
	/** Channel ids, or null for every enabled channel. */
	channels: number[] | null;
}

export function defaultSetting(id: RuleId): RuleSetting {
	const r = RULE[id];
	return { enabled: r.off !== true, threshold: r.threshold, minutes: r.minutes, channels: null };
}
