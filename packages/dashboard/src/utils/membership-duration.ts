export const MEMBERSHIP_DURATIONS = [
  { seconds: 3600, key: 'organization.accessOneHour' },
  { seconds: 10800, key: 'organization.accessThreeHours' },
  { seconds: 86400, key: 'organization.accessOneDay' },
  { seconds: 604800, key: 'organization.accessOneWeek' },
] as const;

export const membershipDurationLabel = (
  seconds: number | null | undefined,
  t: (key: string) => string
) =>
  t(
    MEMBERSHIP_DURATIONS.find((duration) => duration.seconds === seconds)
      ?.key ?? 'organization.accessUnlimited'
  );
