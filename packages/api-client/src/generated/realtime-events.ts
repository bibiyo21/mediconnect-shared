// GENERATED from mediconnect-backend realtime-events.json (contract v1). Do not edit: run `pnpm generate`.
export const REALTIME_CONTRACT_VERSION = 1 as const;

export interface WalkInRegisteredHint {
  queue_id: string;
  clinic_location_id: string;
  doctor_profile_id: string | null;
  entry_id: string;
  queue_label: string;
  status: string;
  waiting_count: number;
  queue_version: number;
  occurred_at: string;
}
export interface WalkInQueueUpdatedHint {
  queue_id: string;
  clinic_location_id: string;
  doctor_profile_id: string | null;
  status: string;
  waiting_count: number;
  queue_version: number;
  occurred_at: string;
}
export interface WalkInEntryUpdatedHint {
  entry_id: string;
  status: string;
  queue_version: number;
  occurred_at: string;
}
export interface DoctorCheckedInHint {
  doctor_profile_id: string;
  clinic_location_id: string;
  session_id: string;
  status: string;
  version: number;
}
export interface DoctorCheckedOutHint {
  doctor_profile_id: string;
  clinic_location_id: string;
  session_id: string;
  status: string;
  version: number;
}
export interface DoctorPresenceUpdatedHint {
  doctor_profile_id: string;
  clinic_location_id: string;
  session_id: string;
  status: string;
  version: number;
}
export interface DoctorBreakStartedHint {
  doctor_profile_id: string;
  clinic_location_id: string;
  session_id: string;
  break_expected_end_at: string;
  version: number;
}
export interface DoctorBreakEndedHint {
  doctor_profile_id: string;
  clinic_location_id: string;
  session_id: string;
  version: number;
}
export interface NotificationCreatedHint {
  notification_id: string;
  type: string;
}

export type RealtimeEventName = 'WalkInRegistered' | 'WalkInQueueUpdated' | 'WalkInEntryUpdated' | 'DoctorCheckedIn' | 'DoctorCheckedOut' | 'DoctorPresenceUpdated' | 'DoctorBreakStarted' | 'DoctorBreakEnded' | 'NotificationCreated';

export interface RealtimeHintMap {
  WalkInRegistered: WalkInRegisteredHint;
  WalkInQueueUpdated: WalkInQueueUpdatedHint;
  WalkInEntryUpdated: WalkInEntryUpdatedHint;
  DoctorCheckedIn: DoctorCheckedInHint;
  DoctorCheckedOut: DoctorCheckedOutHint;
  DoctorPresenceUpdated: DoctorPresenceUpdatedHint;
  DoctorBreakStarted: DoctorBreakStartedHint;
  DoctorBreakEnded: DoctorBreakEndedHint;
  NotificationCreated: NotificationCreatedHint;
}

/** Channel name templates per event, as documented in the contract (client prefix presence-). */
export const REALTIME_EVENT_CHANNELS = {
  WalkInRegistered: ["presence-clinic.{locationId}.queue","presence-doctor.{doctorProfileId}"],
  WalkInQueueUpdated: ["presence-clinic.{locationId}.queue","presence-doctor.{doctorProfileId}"],
  WalkInEntryUpdated: ["presence-user.{userId}"],
  DoctorCheckedIn: ["presence-clinic.{locationId}"],
  DoctorCheckedOut: ["presence-clinic.{locationId}"],
  DoctorPresenceUpdated: ["presence-clinic.{locationId}"],
  DoctorBreakStarted: ["presence-clinic.{locationId}"],
  DoctorBreakEnded: ["presence-clinic.{locationId}"],
  NotificationCreated: ["presence-user.{userId}"],
} as const;
