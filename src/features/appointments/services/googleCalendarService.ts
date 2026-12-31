import { getCalendarClient, CALENDAR_ID, DEFAULT_MEETING_DURATION_MINUTES } from '@/lib/google/calendarClient'
import type { AppointmentSlot, CreateAppointmentInput } from '../types'
import { db } from '@/lib/db'
import { buildSlots, dateInTimeZone, zonedTimeToUtc } from './slots'

/**
 * Obtiene los slots libres del calendario para una fecha dada.
 * Usa FreeBusy API para detectar bloques ocupados.
 */
export async function getAvailableSlots(
  date?: string, // YYYY-MM-DD, default hoy
  durationMinutes = DEFAULT_MEETING_DURATION_MINUTES
): Promise<AppointmentSlot[]> {
  const calendar = getCalendarClient()

  // Configuración desde env
  const availableDays = (process.env.APPOINTMENTS_AVAILABLE_DAYS ?? '1,2,3,4,5,6')
    .split(',').map(Number)
  const startHour = process.env.APPOINTMENTS_START_HOUR ?? '15:00'
  const endHour = process.env.APPOINTMENTS_END_HOUR ?? '20:00'
  const timeZone = process.env.APPOINTMENTS_TIMEZONE ?? 'America/Mexico_City'

  const now = new Date()
  const targetDate = date ?? dateInTimeZone(now, timeZone)

  const dayOfWeek = new Date(`${targetDate}T12:00:00Z`).getUTCDay()
  if (!availableDays.includes(dayOfWeek)) return []

  const freeBusy = await calendar.freebusy.query({
    requestBody: {
      timeMin: zonedTimeToUtc(targetDate, startHour, timeZone).toISOString(),
      timeMax: zonedTimeToUtc(targetDate, endHour, timeZone).toISOString(),
      items: [{ id: CALENDAR_ID }],
    },
  })
  const busy = (freeBusy.data.calendars?.[CALENDAR_ID]?.busy ?? []).map(b => ({
    start: new Date(b.start!),
    end: new Date(b.end!),
  }))

  return buildSlots({ date: targetDate, startHour, endHour, timeZone, durationMinutes, busy, now })
}

/**
 * Crea un evento en Google Calendar con conferencia Meet.
 */
export async function createAppointment(input: CreateAppointmentInput): Promise<{
  googleEventId: string
  meetLink: string
}> {
  const calendar = getCalendarClient()

  const event = await calendar.events.insert({
    calendarId: CALENDAR_ID,
    conferenceDataVersion: 1,
    requestBody: {
      summary: `Consultoría con ${input.leadName}`,
      description: input.notes ?? 'Sesión de consultoría agendada desde el widget.',
      start: { dateTime: input.startTime, timeZone: 'America/Mexico_City' },
      end: { dateTime: input.endTime, timeZone: 'America/Mexico_City' },
      attendees: [{ email: input.leadEmail, displayName: input.leadName }],
      conferenceData: {
        createRequest: {
          requestId: `widget-${Date.now()}`,
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      },
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'email', minutes: 60 },
          { method: 'popup', minutes: 15 },
        ],
      },
    },
  })

  const googleEventId = event.data.id!
  const meetLink = event.data.conferenceData?.entryPoints?.find(
    e => e.entryPointType === 'video'
  )?.uri ?? ''

  return { googleEventId, meetLink }
}

/**
 * Crea la cita completa: evento en Google + registro en DB.
 */
export async function bookAppointment(input: CreateAppointmentInput): Promise<{
  meetLink: string
  googleEventId: string
  appointmentId: string
}> {
  const { googleEventId, meetLink } = await createAppointment(input)

  const rows = await db`
    INSERT INTO appointments ${db({
      session_id: input.sessionId,
      lead_id: input.leadId,
      google_event_id: googleEventId,
      meet_link: meetLink,
      start_time: input.startTime,
      end_time: input.endTime,
      notes: input.notes ?? null,
    })}
    RETURNING id
  `
  if (!rows[0]) throw new Error('Error guardando cita')

  const appointmentId = rows[0].id as string

  // Actualizar sesión
  await db`
    UPDATE widget_sessions
    SET appointment_id = ${appointmentId},
        intent_detected = 'booked',
        last_active = ${new Date().toISOString()}
    WHERE id = ${input.sessionId}
  `

  return { meetLink, googleEventId, appointmentId }
}
