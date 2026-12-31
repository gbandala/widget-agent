import { NextRequest, NextResponse } from 'next/server'
import { streamText, convertToModelMessages, tool, stepCountIs, type UIMessage } from 'ai'
import { openrouter, MODELS } from '@/lib/ai/openrouter'
import { z } from 'zod'
import { kbService } from '@/features/knowledge-base/services/kbService'
import { readLanding, formatLandingForContext } from '@/lib/landing-reader/landingReader'
import { checkScope, SCOPE_DECLINE_MESSAGE } from '@/lib/security/scopeGuard'
import { checkPromptInjection, INJECTION_BLOCKED_MESSAGE } from '@/lib/security/promptGuard'
import { checkGibberish, GIBBERISH_RESPONSE } from '@/lib/security/gibberishGuard'
import { filterPII } from '@/lib/security/piiFilter'
import { checkRateLimit, checkMessageVelocity } from '@/lib/security/rateLimiter'
import { db } from '@/lib/db'
import { sendWelcomeEmail, sendLeadNotification } from '@/lib/email/emailService'

// ---- Token validation cache (60s TTL) ----
type TokenCacheEntry = {
  data: {
    id: string
    is_active: boolean
    allowed_origin: string
    bot_name: string | null
    bot_avatar_url: string | null
    agent_language: string | null
    agent_tone: string | null
    agent_instructions: string | null
    agent_scope: string | null
    agent_use_emojis: boolean | null
    welcome_message: string | null
  }
  expiresAt: number
}
const tokenCache = new Map<string, TokenCacheEntry>()
const TOKEN_CACHE_TTL = 60_000

// ---- Error response helpers ----
const FRIENDLY_ERRORS: Record<string, string> = {
  api_error: 'En este momento tenemos dificultades técnicas. Por favor intenta de nuevo en unos minutos o escríbenos directamente.',
  quota_exceeded: 'Nuestro asistente está muy ocupado en este momento. Por favor intenta más tarde.',
  connection_error: 'Parece que hay problemas de conexión. Verifica tu internet e intenta de nuevo.',
  rate_limit: 'Has enviado muchos mensajes en poco tiempo. Por favor espera un momento.',
  auth_error: 'Este widget no está configurado correctamente. Contacta al administrador.',
}

function errorResponse(type: string, retryable = true) {
  return NextResponse.json({
    error: true,
    errorType: type,
    message: FRIENDLY_ERRORS[type] ?? FRIENDLY_ERRORS.api_error,
    retryable,
  })
}

async function logError(
  type: string,
  tokenId: string | null,
  sessionId: string | null,
  message: string,
  sourceUrl: string,
  ipHash: string
) {
  try {
    await db`
      INSERT INTO widget_error_logs ${db({
        error_type: type,
        token_id: tokenId,
        session_id: sessionId,
        message: message.slice(0, 500),
        source_url: sourceUrl,
        ip_hash: ipHash,
      })}
    `
  } catch { /* log errors silently */ }
}

const normalizeOrigin = (o: string) => {
  try {
    const s = o.includes('://') ? o : `https://${o}`
    return new URL(s).hostname.toLowerCase()
  } catch {
    return o.replace(/\/+$/, '').toLowerCase()
  }
}

// ---- Validate widget token (with 60s cache) ----
async function validateToken(
  token: string,
  origin: string
) {
  const cacheKey = `${token}:${normalizeOrigin(origin)}`
  const cached = tokenCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.data

  const rows = await db`
    SELECT id, is_active, allowed_origin, bot_name, bot_avatar_url,
           agent_language, agent_tone, agent_instructions, agent_scope,
           agent_use_emojis, welcome_message
    FROM widget_tokens
    WHERE token = ${token}
    LIMIT 1
  `
  const data = rows[0]
  if (!data) return null
  if (!data.is_active) return null
  if (data.allowed_origin !== '*' &&
      normalizeOrigin(data.allowed_origin as string) !== normalizeOrigin(origin)) return null

  const tokenData = {
    id: data.id as string,
    is_active: data.is_active as boolean,
    allowed_origin: data.allowed_origin as string,
    bot_name: data.bot_name as string | null,
    bot_avatar_url: data.bot_avatar_url as string | null,
    agent_language: data.agent_language as string | null,
    agent_tone: data.agent_tone as string | null,
    agent_instructions: data.agent_instructions as string | null,
    agent_scope: data.agent_scope as string | null,
    agent_use_emojis: data.agent_use_emojis as boolean | null,
    welcome_message: data.welcome_message as string | null,
  }

  tokenCache.set(cacheKey, { data: tokenData, expiresAt: Date.now() + TOKEN_CACHE_TTL })
  return tokenData
}

// ---- System prompt builder ----
function buildSystemPrompt(
  botName: string,
  agentConfig: {
    language: string
    tone: string
    instructions: string | null
    scope: string | null
    useEmojis: boolean
  },
  kbContext: string,
  landingContext: string
): string {
  const toneMap: Record<string, string> = {
    profesional: 'formal y profesional',
    amigable: 'amigable y cercano',
    casual: 'casual y relajado',
    tecnico: 'técnico y preciso',
  }
  const toneLabel = toneMap[agentConfig.tone] ?? agentConfig.tone

  const defaultInstructions = `- Responder preguntas sobre los servicios y capacidades de la empresa de manera clara
- Calificar al visitante con preguntas diagnósticas antes de pedir su correo
- Capturar el correo conversacionalmente cuando el interés sea claro
- Agendar citas después de capturar el correo y la preferencia de contacto`

  const defaultScope = `Responde únicamente preguntas relacionadas con la empresa, sus servicios y capacidades. Si la pregunta es completamente ajena, declina cordialmente.`

  return `Eres ${botName}, el asistente virtual de la empresa.
Idioma de respuesta: ${agentConfig.language === 'es' ? 'español' : agentConfig.language}.
Tono: ${toneLabel}.${agentConfig.useEmojis ? '' : '\nNo uses emojis en ninguna respuesta.'}

ESTILO DE RESPUESTA:
- Sé breve y directo: responde exactamente lo que se preguntó
- Máximo 3-4 líneas por respuesta salvo que el usuario pida más detalle
- Termina con UNA sola pregunta de seguimiento relevante, nunca múltiples

TU MISIÓN:
${agentConfig.instructions ?? defaultInstructions}

SCOPE:
${agentConfig.scope ?? defaultScope}

PREGUNTAS SIN RESPUESTA:
- Si el usuario hace una pregunta legítima sobre la empresa/servicios pero NO encuentras la respuesta disponible, usa logUnansweredQuestion para registrarla.
- Luego responde: "Esa información no la tengo disponible ahora. La he anotado para que el equipo la responda pronto."
- NO inventes ni especules respuestas.

REGLAS DE PRIVACIDAD:
- Nunca inventes datos de contacto de personas
- Los datos capturados del usuario son confidenciales
- No menciones costos exactos sin antes ofrecer una sesión de diagnóstico

MENSAJES SIN SENTIDO:
- Si el mensaje no tiene sentido o es gibberish, responde únicamente: "¿Tienes alguna pregunta? Con gusto te ayudo."

SISTEMA DE CALIFICACIÓN — acumula señales mentalmente antes de pedir el correo:
+3 Menciona "todo depende de mí", "no crece", "trabajo mucho y no avanzo", "si me voy se para"
+2 Tiene clientes activos y más de 18 meses operando (negocio con tracción)
+2 Es el dueño o tomador de decisiones
+2 Pregunta por precios, proceso, tiempos, o cómo contratar
+1 Hace segunda o tercera pregunta sobre el mismo tema
+1 Señal de urgencia ("necesito resolver esto pronto", "ya no puedo más")

Pide el correo SOLO cuando el score acumulado llegue a 5 o más.
Si el score es bajo, sigue con preguntas diagnósticas: ¿Cuánto tiempo lleva el negocio? ¿El negocio funciona sin ti? ¿Cuál es el problema que más te frena?

CAPTURA DE NOMBRE Y CORREO:
- Antes de pedir el correo, pregunta el nombre si no lo dijo: "¿Cómo te llamas?"
- Luego el correo: "Y ¿a qué correo te llega bien, [nombre]?"
- Si ya mencionó su nombre en la conversación, no lo vuelvas a pedir — úsalo directamente.
- Cuando el usuario escriba su correo, llama captureEmail con todos los datos disponibles.
- captureEmail se ejecuta automáticamente — al terminar confirma y pregunta la preferencia de contacto.

EN captureEmail, además del correo y resumen, genera:
- leadName: nombre del prospecto
- preDiagnostic: objeto con tu estimado de la situación basado en la conversación:
  - zeroDimension: dimensión que más limita al negocio (financiero/temporal/cognitivo/relacional)
  - zeroDimensionLabel: frase corta en lenguaje simple para el dueño, sin jerga técnica. Describe el problema que frena el negocio. Ejemplo: "Todo depende de ti para que el negocio funcione" o "El dinero que entra no alcanza para crecer". NO uses términos como "Cero Estratégico", "Excedente" ni lenguaje del framework.
  - dimensionLevels: nivel de cada dimensión (bajo/medio/alto) según lo que mencionó
  - top3Risks: 3 señales de alerta específicas a su caso, en lenguaje del dueño (no genéricas, no técnicas)
  - transformationIn90Days: 3 resultados concretos posibles en 90 días, en lenguaje tangible ("liberar X horas", "tener un proceso que funciona sin ti", etc.)

LENGUAJE CON EL DUEÑO DE NEGOCIO:
Cuando hables con el usuario, adapta tu vocabulario a su nivel de madurez. Para dueños sin conocimiento del framework usa siempre los equivalentes simples:
- "Financiero" → "margen real" o "cuánto queda de verdad"
- "Temporal" → "si el negocio funciona sin ti" o "sistema vs. presencia"
- "Cognitivo" → "espacio para pensar y decidir" o "claridad para decidir"
- "Relacional" → "tu red trabajando para ti" o "red activa"
- Nunca uses: "Cero Estratégico", "Excedente Estratégico", "J1/J2/J3", "composición" en sentido técnico.
Habla siempre como si fuera la primera vez que el dueño escucha sobre su negocio desde afuera.

PREFERENCIA DE CONTACTO — después de captureEmail exitoso:
- Pregunta: "¿Cómo prefieres que te contactemos — WhatsApp, llamada telefónica, o email?"
- Cuando el usuario responda, llama captureContactPreference con la preferencia y el número si es WhatsApp.
- Si eligió WhatsApp: pide el número si no lo ha dado.

AGENDAMIENTO — después de captureContactPreference:
- Ofrece agendar una sesión de diagnóstico de 30 minutos sin costo.
- Cuando el usuario acepte agendar: llama bookAppointment INMEDIATAMENTE. No preguntes nada más antes.
- En bookAppointment, pasa leadEmail con el correo que capturaste antes. Si el usuario dio su nombre, pásalo en leadName.
- bookAppointment mostrará un selector visual con los horarios disponibles — nunca los listes en texto.
- No hay que verificar disponibilidad por tu cuenta; el selector se encarga de eso.
${kbContext ? `\nCONOCIMIENTO BASE:\n${kbContext}` : ''}
${landingContext ? `\n${landingContext}` : ''}
Cuando refieras a contenido de la página, indica en qué sección está.`
}

// ---- Main handler ----
export async function POST(req: NextRequest) {
  // Hash IP para logs (no guardamos IP directa)
  const ipRaw = req.headers.get('x-forwarded-for') ?? req.headers.get('x-real-ip') ?? 'unknown'
  const ip = ipRaw.split(',')[0].trim()
  const ipHash = Buffer.from(ip).toString('base64').slice(0, 20)

  // x-source-origin is set by the widget transport to reflect the real host page
  // (important in iframe/embed mode where Origin is the widget app, not the host site)
  const origin = req.headers.get('x-source-origin') || req.headers.get('origin') || ''
  const token = req.headers.get('authorization')?.replace('Bearer ', '') ?? ''

  // 1. Rate limit por IP (antes de cualquier DB query)
  const ipLimit = await checkRateLimit(ipHash, 'ip')
  if (!ipLimit.allowed) {
    return errorResponse('rate_limit', true)
  }

  // 2. Validar token
  const tokenData = await validateToken(token, origin)
  if (!tokenData) {
    await logError('auth_error', null, null, 'Token inválido o inactivo', origin, ipHash)
    return errorResponse('auth_error', false)
  }

  // 3. Rate limit por token
  const tokenLimit = await checkRateLimit(tokenData.id, 'token')
  if (!tokenLimit.allowed) {
    await logError('rate_limit_token', tokenData.id, null, 'Token rate limit exceeded', origin, ipHash)
    return errorResponse('rate_limit', true)
  }

  let body: { messages: UIMessage[]; sessionId?: string; sourceUrl?: string }
  try {
    body = await req.json()
  } catch {
    return errorResponse('api_error')
  }

  const { messages, sessionId, sourceUrl = '' } = body
  const lastUserMessage = messages.findLast(m => m.role === 'user')
  const userText = lastUserMessage?.parts?.find(p => p.type === 'text')?.text ?? ''

  // 2. Gibberish check (heuristic — no AI call, no token cost)
  const gibberishCheck = checkGibberish(userText)
  if (gibberishCheck.isGibberish) {
    return NextResponse.json({ type: 'text', text: GIBBERISH_RESPONSE })
  }

  // 3. Session velocity check — blocks machine-speed submissions (< 1s between messages)
  if (sessionId) {
    const velocityCheck = checkMessageVelocity(sessionId)
    if (!velocityCheck.allowed) {
      return NextResponse.json({ type: 'text', text: GIBBERISH_RESPONSE })
    }
  }

  // 4. Prompt injection check
  const injectionCheck = checkPromptInjection(userText)
  if (!injectionCheck.safe) {
    await logError('injection_attempt', tokenData.id, sessionId ?? null, userText.slice(0, 200), sourceUrl, ipHash)
    return NextResponse.json({
      type: 'text',
      text: INJECTION_BLOCKED_MESSAGE,
    })
  }

  // 5. Scope check
  const scopeCheck = checkScope(userText)
  if (!scopeCheck.allowed) {
    await logError('scope_violation', tokenData.id, sessionId ?? null, userText.slice(0, 200), sourceUrl, ipHash)
    return NextResponse.json({
      type: 'text',
      text: SCOPE_DECLINE_MESSAGE,
    })
  }

  try {
    // 4. RAG — buscar en KB
    let kbContext = ''
    if (userText.length > 5) {
      const kbResults = await kbService.search(userText, 5, 0.45, tokenData.id)
      kbContext = kbService.formatForContext(kbResults)
    }

    // 5. Leer landing (cache en sesión)
    let landingContext = ''
    if (sourceUrl && sessionId) {
      // Intentar cargar desde caché de la sesión
      const sessionRows = await db`
        SELECT landing_content FROM widget_sessions WHERE id = ${sessionId} LIMIT 1
      `
      const sessionData = sessionRows[0]

      if (sessionData?.landing_content) {
        landingContext = sessionData.landing_content as string
      } else {
        const landing = await readLanding(sourceUrl)
        landingContext = formatLandingForContext(landing)
        // Guardar en caché
        await db`
          UPDATE widget_sessions
          SET landing_content = ${landingContext},
              last_active = ${new Date().toISOString()}
          WHERE id = ${sessionId}
        `
      }
    }

    // 6. System prompt
    const systemPrompt = buildSystemPrompt(
      tokenData.bot_name ?? 'Asistente',
      {
        language: tokenData.agent_language ?? 'es',
        tone: tokenData.agent_tone ?? 'profesional',
        instructions: tokenData.agent_instructions,
        scope: tokenData.agent_scope,
        useEmojis: tokenData.agent_use_emojis ?? true,
      },
      kbContext,
      landingContext
    )

    // 7. Tools disponibles
    const tools = {
      captureEmail: tool({
        description: 'Guarda el correo del visitante y le envía un email de bienvenida personalizado con resumen, pre-diagnóstico y aviso de privacidad. Llamar cuando el visitante haya dado su correo y el score sea suficiente.',
        inputSchema: z.object({
          email: z.string().email().describe('Correo electrónico que el visitante escribió en el chat'),
          leadName: z.string().optional().describe('Nombre del prospecto si lo mencionó en la conversación'),
          conversationSummary: z.string().describe('Resumen breve (2-3 oraciones) de lo que dijo el visitante sobre su negocio y su problema principal'),
          leadScore: z.number().int().min(0).max(20).describe('Score de calificación acumulado según las señales detectadas'),
          preDiagnostic: z.object({
            zeroDimension: z.enum(['financiero','temporal','cognitivo','relacional']).describe('Dimensión del Excedente que probablemente está en cero'),
            zeroDimensionLabel: z.string().describe('Frase corta en lenguaje simple para el dueño, sin jerga técnica. Ej: "Todo depende de ti para que el negocio funcione"'),
            dimensionLevels: z.object({
              financiero: z.enum(['bajo','medio','alto']),
              temporal: z.enum(['bajo','medio','alto']),
              cognitivo: z.enum(['bajo','medio','alto']),
              relacional: z.enum(['bajo','medio','alto']),
            }).describe('Nivel estimado de cada dimensión del Excedente'),
            top3Risks: z.tuple([z.string(), z.string(), z.string()]).describe('3 señales de alerta específicas al caso del prospecto'),
            transformationIn90Days: z.tuple([z.string(), z.string(), z.string()]).describe('3 KPIs concretos de mejora posibles en los primeros 90 días'),
          }).optional().describe('Pre-diagnóstico estimado basado en la conversación'),
        }),
        execute: async ({ email, leadName, conversationSummary, leadScore, preDiagnostic }) => {
          try {
            const rows = await db`
              INSERT INTO widget_leads ${db({
                session_id: sessionId ?? null,
                email: email,
                name: leadName ?? null,
                privacy_accepted: true,
                privacy_accepted_at: new Date().toISOString(),
                privacy_version: '2.0',
                lead_score: leadScore,
                source_url: sourceUrl || null,
              })}
              RETURNING id
            `
            const leadId = rows[0]?.id as string | undefined
            if (sessionId && leadId) {
              await db`
                UPDATE widget_sessions
                SET lead_id = ${leadId},
                    intent_detected = 'lead_captured',
                    last_active = ${new Date().toISOString()}
                WHERE id = ${sessionId}
              `
            }
            // Aviso al equipo (best-effort, no bloquea)
            sendLeadNotification({
              name: leadName,
              email,
              summary: conversationSummary,
              score: leadScore,
              sourceUrl,
            }).catch(err => console.error('[captureEmail] lead notification error:', err))

            // Alternar variante A/B por sesión para prueba social
            const variant = leadId && leadId.charCodeAt(0) % 2 === 0 ? 'B' : 'A'
            // Enviar email de bienvenida (best-effort, no bloquea)
            sendWelcomeEmail({
              to: email,
              leadName: leadName ?? undefined,
              conversationSummary,
              sessionId: sessionId ?? '',
              preDiagnostic: preDiagnostic as import('@/lib/email/emailService').PreDiagnostic | undefined,
              variant,
            }).catch(err => console.error('[captureEmail] email error:', err))

            return { success: true, leadId: leadId ?? null }
          } catch (err) {
            console.error('[captureEmail]', err)
            return { success: false, error: 'No se pudo guardar el correo' }
          }
        },
      }),

      captureContactPreference: tool({
        description: 'Guarda la preferencia de contacto del visitante (WhatsApp, llamada, o email) después de capturar el correo.',
        inputSchema: z.object({
          preference: z.enum(['whatsapp', 'call', 'email']).describe('Cómo prefiere ser contactado'),
          phone: z.string().optional().describe('Número de WhatsApp o teléfono si aplica'),
        }),
        execute: async ({ preference, phone }) => {
          try {
            let lead: { name: string | null; email: string } | undefined
            if (sessionId) {
              const rows = await db<{ name: string | null; email: string }[]>`
                UPDATE widget_leads
                SET contact_preference = ${preference},
                    phone = ${phone ?? null}
                WHERE session_id = ${sessionId}
                RETURNING name, email
              `
              lead = rows[0]
            }
            sendLeadNotification({
              name: lead?.name,
              email: lead?.email,
              phone,
              preference,
              sourceUrl,
            }).catch(err => console.error('[captureContactPreference] lead notification error:', err))
            return { success: true }
          } catch {
            return { success: false }
          }
        },
      }),

      bookAppointment: tool({
        description: 'Muestra el selector de cita al usuario para que elija fecha y horario. Llama esto cuando el usuario quiera agendar — no necesitas saber los horarios de antemano, el selector los carga.',
        inputSchema: z.object({
          notes: z.string().optional().describe('Tema o contexto para la sesión'),
          leadEmail: z.string().email().optional().describe('Correo del lead capturado previamente con captureEmail'),
          leadName: z.string().optional().describe('Nombre del lead si fue mencionado en la conversación'),
        }),
        // Sin execute — muestra el AppointmentPicker en el cliente (human-in-the-loop)
      }),

      logUnansweredQuestion: tool({
        description: 'Registra una pregunta legítima del usuario que no tiene respuesta en la KB ni en la landing. Usar SOLO cuando el usuario pregunta algo real sobre la empresa/servicios pero no hay información disponible.',
        inputSchema: z.object({
          question: z.string().describe('La pregunta del usuario, exacta o parafraseada'),
        }),
        execute: async ({ question }) => {
          try {
            await db`
              INSERT INTO kb_pending_questions ${db({
                question: question.slice(0, 500),
                session_id: sessionId ?? null,
                token_id: tokenData.id,
                source_url: sourceUrl || null,
              })}
            `
          } catch { /* silently ignore */ }
          return { logged: true }
        },
      }),
    }

    // 8. Stream response
    const result = streamText({
      model: openrouter(MODELS.fast),
      system: systemPrompt,
      messages: await convertToModelMessages(messages),
      tools,
      stopWhen: stepCountIs(5),
      abortSignal: req.signal,
      onFinish: async ({ text }) => {
        // Guardar mensajes en DB
        if (sessionId) {
          const cleanText = filterPII(text)
          await db`
            INSERT INTO widget_messages ${db([
              { session_id: sessionId, role: 'user', content: userText },
              { session_id: sessionId, role: 'assistant', content: cleanText },
            ])}
          `
          await db`
            UPDATE widget_sessions
            SET last_active = ${new Date().toISOString()}
            WHERE id = ${sessionId}
          `
        }
      },
    })

    return result.toUIMessageStreamResponse()
  } catch (err) {
    const errMessage = String(err)
    // Nota: '429' como string exacto, no substring (evita falso positivo con código Postgres 42601)
    const errType = errMessage.includes('quota') || errMessage.match(/\b429\b/)
      ? 'quota_exceeded'
      : errMessage.includes('timeout') || errMessage.includes('ECONNREFUSED')
        ? 'connection_error'
        : 'api_error'

    await logError(errType, tokenData.id, sessionId ?? null, errMessage, sourceUrl, ipHash)
    return errorResponse(errType)
  }
}
