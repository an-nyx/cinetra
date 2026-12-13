export type StatusValue = { status?: string | null; completed: boolean };
export type PersonalStatusChoice = 'watching' | 'completed' | 'dropped';
export function effectiveStatus(value: StatusValue | null | undefined): string | null;

export function createStatusMutation<R extends { show: StatusValue }>(options: {
  confirmed: StatusValue | null | undefined;
  save: (status: PersonalStatusChoice) => Promise<R>;
  apply: (value: StatusValue) => void;
  settled: (result: R) => void;
  failed: (error: unknown, confirmed: StatusValue, attempted: StatusValue) => void;
}): {
  select(status: PersonalStatusChoice): void;
  readonly pending: boolean;
  readonly choices: number;
  readonly confirmed: StatusValue;
  observe(value: StatusValue | null | undefined): void;
  dispose(): void;
};
