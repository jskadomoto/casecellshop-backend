import { STATUS_CODES } from 'node:http'
import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify'

// Sem $id e sem $ref: o schema é inlinado em cada rota. Ele precisa declarar todos
// os campos porque o fast-json-stringify remove o que não estiver no schema, sem
// erro e sem log — schema de resposta no Fastify é filtro, não documentação.
export const PROBLEM_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    detail: { type: 'string' },
    correlationId: { type: 'string' },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['field', 'message'],
        additionalProperties: false,
      },
    },
  },
  required: ['type', 'title', 'status', 'correlationId'],
  additionalProperties: false,
}

export function problemResponses(
  ...statuses: Array<number | '4xx' | '5xx'>
): Record<string, typeof PROBLEM_SCHEMA> {
  const responses: Record<string, typeof PROBLEM_SCHEMA> = {}
  for (const status of statuses) {
    responses[String(status)] = PROBLEM_SCHEMA
  }
  return responses
}

export interface FieldError {
  field: string
  message: string
}

export interface AppErrorOptions {
  type?: string
  detail?: string
  errors?: FieldError[]
}

export class AppError extends Error {
  readonly status: number
  readonly title: string
  readonly type: string
  readonly detail?: string
  readonly errors?: FieldError[]

  constructor(status: number, title: string, options: AppErrorOptions = {}) {
    super(options.detail ?? title)
    this.name = 'AppError'
    this.status = status
    this.title = title
    this.type = options.type ?? 'about:blank'
    this.detail = options.detail
    this.errors = options.errors
  }
}

interface ProblemBody {
  type: string
  title: string
  status: number
  detail?: string
  correlationId: string
  errors?: FieldError[]
}

function sendProblem(reply: FastifyReply, body: ProblemBody): void {
  void reply.status(body.status).type('application/problem+json').send(body)
}

export function registerProblemHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    sendProblem(reply, {
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: `Route ${request.method} ${request.url} not found`,
      correlationId: request.id,
    })
  })

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation !== undefined) {
      sendProblem(reply, {
        type: 'about:blank',
        title: 'Unprocessable Entity',
        status: 422,
        detail: 'Request failed validation',
        correlationId: request.id,
        errors: error.validation.map((issue) => ({
          field:
            issue.instancePath !== ''
              ? issue.instancePath.slice(1).replaceAll('/', '.')
              : typeof issue.params['missingProperty'] === 'string'
                ? issue.params['missingProperty']
                : '',
          message: issue.message ?? 'invalid value',
        })),
      })
      return
    }

    if (error instanceof AppError) {
      sendProblem(reply, {
        type: error.type,
        title: error.title,
        status: error.status,
        detail: error.detail,
        correlationId: request.id,
        ...(error.errors === undefined ? {} : { errors: error.errors }),
      })
      return
    }

    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500
    if (statusCode >= 400 && statusCode < 500) {
      sendProblem(reply, {
        type: 'about:blank',
        title: STATUS_CODES[statusCode] ?? 'Client Error',
        status: statusCode,
        detail: error.message,
        correlationId: request.id,
      })
      return
    }

    // A mensagem original só vai para o log: um 500 nunca vaza detalhe interno.
    request.log.error({ err: error }, 'unhandled error')
    sendProblem(reply, {
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      detail: 'An unexpected error occurred',
      correlationId: request.id,
    })
  })
}
