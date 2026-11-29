/**
 * Codex reports included quota separately from pay-per-use credits. Read only the core bucket and
 * retain only enough of one response's telemetry to tell whether credits can mask exhausted quota.
 * Upstream wire shapes: openai/codex's codex-rs/codex-api/src/rate_limits.rs.
 */
interface QuotaObservation {
	readonly limitReached?: boolean;
	readonly primaryExhausted?: boolean;
	readonly secondaryExhausted?: boolean;
	readonly finiteCreditsAvailable?: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function exhaustion(percent: unknown): boolean | undefined {
	return typeof percent === "number" && Number.isFinite(percent) && percent >= 0 ? percent >= 100 : undefined;
}

function headerExhaustion(value: string | null): boolean | undefined {
	return value?.trim() ? exhaustion(Number(value)) : undefined;
}

function booleanHeader(value: string | null): boolean | undefined {
	switch (value?.toLowerCase()) {
		case "true":
		case "1":
			return true;
		case "false":
		case "0":
			return false;
		default:
			return undefined;
	}
}

function finiteCredits(hasCredits: unknown, unlimited: unknown, balance: unknown): boolean | undefined {
	if (typeof hasCredits !== "boolean" || typeof unlimited !== "boolean") return undefined;
	if (!hasCredits || unlimited) return false;
	if (balance == null) return true; // The backend can report availability without disclosing a balance.
	return typeof balance === "string" && Number.isFinite(Number(balance)) && Number(balance) > 0;
}

export function observeCodexQuota(headers?: Headers) {
	let quota: QuotaObservation = headers
		? {
				primaryExhausted: headerExhaustion(headers.get("x-codex-primary-used-percent")),
				secondaryExhausted: headerExhaustion(headers.get("x-codex-secondary-used-percent")),
				finiteCreditsAvailable: finiteCredits(
					booleanHeader(headers.get("x-codex-credits-has-credits")),
					booleanHeader(headers.get("x-codex-credits-unlimited")),
					headers.get("x-codex-credits-balance"),
				),
			}
		: {};

	return {
		// Updates can omit fields. Later observations override only those fields they actually report.
		observe(event: Record<string, unknown>) {
			const bucket = event.metered_limit_name ?? event.limit_name ?? "codex";
			if (typeof bucket !== "string" || bucket.trim().toLowerCase() !== "codex") return;

			const windows = record(event.rate_limits);
			const credits = record(event.credits);
			const primary = windows?.primary;
			const secondary = windows?.secondary;
			quota = {
				limitReached: typeof windows?.limit_reached === "boolean" ? windows.limit_reached : quota.limitReached,
				primaryExhausted:
					primary === undefined ? quota.primaryExhausted : exhaustion(record(primary)?.used_percent),
				secondaryExhausted:
					secondary === undefined ? quota.secondaryExhausted : exhaustion(record(secondary)?.used_percent),
				finiteCreditsAvailable:
					event.credits === undefined
						? quota.finiteCreditsAvailable
						: finiteCredits(credits?.has_credits, credits?.unlimited, credits?.balance),
			};
		},
		get overflow(): boolean {
			return (
				quota.finiteCreditsAvailable === true &&
				(quota.limitReached === true || quota.primaryExhausted === true || quota.secondaryExhausted === true)
			);
		},
	};
}
