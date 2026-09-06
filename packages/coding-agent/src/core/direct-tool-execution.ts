import type { AgentToolResult } from "@earendil-works/pi-agent-core";

export interface DirectToolCall {
	tool: string;
	arguments: Record<string, unknown>;
}

export interface DirectToolDispatchOptions {
	toolCallId: string;
	sessionId: string;
	executionKey: string;
	signal?: AbortSignal;
}

export interface DirectToolDispatchResult {
	result: AgentToolResult<unknown>;
	isError: boolean;
}

interface Reservation {
	token: string;
	dispatched: boolean;
}

/** Process-owned physical reservations for direct registered-tool execution. */
export class DirectToolExecutionReservations {
	private readonly reservations = new Map<string, Reservation>();

	reserve(key: string, token: string): boolean {
		if (this.reservations.has(key)) return false;
		this.reservations.set(key, { token, dispatched: false });
		return true;
	}

	release(key: string, token: string): void {
		const reservation = this.reservations.get(key);
		if (reservation?.token === token && !reservation.dispatched) {
			this.reservations.delete(key);
		}
	}

	async dispatch<T>(key: string, token: string, execute: () => Promise<T>): Promise<T> {
		const reservation = this.reservations.get(key);
		if (!reservation || reservation.token !== token) {
			throw new Error(`No matching tool execution reservation for "${key}".`);
		}
		if (reservation.dispatched) {
			throw new Error(`Tool execution reservation "${key}" was already dispatched.`);
		}
		reservation.dispatched = true;
		try {
			return await execute();
		} finally {
			if (this.reservations.get(key) === reservation) {
				this.reservations.delete(key);
			}
		}
	}
}

export const directToolExecutionReservations = new DirectToolExecutionReservations();
