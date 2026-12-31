import type { AppointmentSlot } from '../types'

/** Fecha YYYY-MM-DD de un instante en la zona indicada. */
export function dateInTimeZone(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(instant)
}

/** Instante UTC que corresponde a una hora de pared en la zona indicada. */
export function zonedTimeToUtc(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  const wall = Date.UTC(year, month - 1, day, hour, minute)

  const offsetAt = (instant: number) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(new Date(instant))
    const get = (type: string) => Number(parts.find(p => p.type === type)?.value)
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - instant
  }

  // Segunda pasada: el desfase puede cambiar si hay horario de verano
  const guess = wall - offsetAt(wall)
  return new Date(wall - offsetAt(guess))
}

export interface SlotOptions {
  date: string
  startHour: string
  endHour: string
  timeZone: string
  durationMinutes: number
  busy: { start: Date; end: Date }[]
  now: Date
}

/** Horarios libres del día, en la zona del consultor y sin horas ya pasadas. */
export function buildSlots({
  date, startHour, endHour, timeZone, durationMinutes, busy, now,
}: SlotOptions): AppointmentSlot[] {
  const dayEnd = zonedTimeToUtc(date, endHour, timeZone).getTime()
  const step = durationMinutes * 60_000
  const day = new Intl.DateTimeFormat('es-MX', { timeZone, weekday: 'long', day: 'numeric', month: 'short' })
  const hour = new Intl.DateTimeFormat('es-MX', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

  const slots: AppointmentSlot[] = []
  for (let t = zonedTimeToUtc(date, startHour, timeZone).getTime(); t + step <= dayEnd; t += step) {
    const start = new Date(t)
    const end = new Date(t + step)
    if (start <= now || busy.some(b => start < b.end && end > b.start)) continue
    const label = `${day.format(start)} · ${hour.format(start)} – ${hour.format(end)}`
    slots.push({
      start: start.toISOString(),
      end: end.toISOString(),
      label: label.charAt(0).toUpperCase() + label.slice(1),
    })
  }
  return slots
}
