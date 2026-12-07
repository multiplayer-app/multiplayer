import cors from 'cors'

const TRACE_HEADER_NAME = 'Traceparent'

interface CorsOptions {
  corsDomain?: string | boolean,
  allowedHeaders?: string[],
  exposedHeaders?: string[],
  credentials?: boolean | undefined
}

const CORS_PREFLIGHT_MAX_AGE_SECONDS = 2 * 60 * 60

export const corsMiddlewareOptions = (options?: CorsOptions) => {
  const { corsDomain, allowedHeaders, exposedHeaders } = options || {}
  const _allowedHeaders = [
    'Cookie',
    'Content-Type',
    ...(allowedHeaders || []),
    TRACE_HEADER_NAME,
  ]

  let _credentials: boolean | undefined = true

  if (
    'credentials' in (options || {})
  ) {
    _credentials = options?.credentials
  }

  let origin

  if (typeof corsDomain === 'boolean' || corsDomain === '*') {
    origin = corsDomain
  } else if (typeof corsDomain === 'string') {
    origin = corsDomain.split(',')
  }

  const corsOptions = {
    origin,
    optionsSuccessStatus: 200, // some legacy browsers (IE11, various SmartTVs) choke on 204
    credentials: _credentials,
    // How long a browser may reuse a preflight answer for the same URL, in seconds. Without it
    // Chrome asks again after 5 seconds, so nearly every request costs two round trips. Chrome
    // caps it at 2 hours.
    maxAge: CORS_PREFLIGHT_MAX_AGE_SECONDS,
    ..._allowedHeaders?.length
      ? { allowedHeaders: _allowedHeaders }
      : {},
    ...exposedHeaders?.length
      ? { exposedHeaders }
      : {},
  }

  return corsOptions
}

export const corsMiddleware = (options?: CorsOptions) => {
  const corsOptions = corsMiddlewareOptions(options)

  return cors(corsOptions)
}
