import type { TransactionState } from "@/lib/transaction-engine";

/**
 * Riders on the delivery roster have no sign-in, so they cannot clock in under Attendance, which
 * is for staff accounts. Whoever dispatches deliveries marks them on and off duty instead, and
 * only a rider on duty can be given a delivery. It is not a time sheet: nothing is deducted.
 */
export function riderOnDuty(
  state: Pick<TransactionState, "attendanceRecords">,
  riderId: string,
  date: string,
) {
  const record = state.attendanceRecords.find(
    (row) => row.employeeId === riderId && row.date === date,
  );
  return Boolean(
    record?.clockIn && !record.clockOut && !["ABSENT", "ON_LEAVE", "OFF"].includes(record.status),
  );
}
