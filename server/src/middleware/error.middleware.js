import { AppError } from '../utils/AppError.js';

export const errorMiddleware = (err, req, res, next) => {
  let error = { ...err };
  error.message = err.message;
  error.statusCode = err.statusCode || 500;
  error.status = err.status || 'error';
  error.errorCode = err.errorCode;
  error.isOperational = err.isOperational;

  // Handle Mongoose duplicate key error (code 11000)
  if (err.code === 11000) {
    const keys = Object.keys(err.keyValue || {});
    let message = 'A conflicting record already exists.';
    if (keys.includes('email')) {
      message = 'An account with this email address already exists.';
    } else if (keys.includes('accessCode')) {
      message = 'This assessment access code already exists.';
    } else if (keys.includes('code')) {
      message = 'A course with this code already exists.';
    } else if (keys.length > 0) {
      message = `A duplicate record already exists for ${keys.join(', ')}.`;
    }
    error = new AppError(message, 400, 'DUPLICATE_KEY_ERROR');
  }

  // Handle Mongoose invalid ObjectId / Cast errors
  if (err.name === 'CastError') {
    error = new AppError(`Invalid value provided for ${err.path || 'identifier'}.`, 400, 'INVALID_ID');
  }

  // Handle Mongoose validation errors
  if (err.name === 'ValidationError') {
    const message = Object.values(err.errors).map((val) => val.message).join(', ');
    error = new AppError(message, 400, 'VALIDATION_ERROR');
  }

  // Handle JWT errors
  if (err.name === 'JsonWebTokenError') {
    error = new AppError('Invalid token. Please log in again.', 401, 'INVALID_TOKEN');
  }

  if (err.name === 'TokenExpiredError') {
    error = new AppError('Token has expired. Please log in again.', 401, 'EXPIRED_TOKEN');
  }

  // Full server-side diagnostic logging (never logs raw secrets or request bodies)
  if (error.statusCode >= 500) {
    console.error(`[Error Diagnostics] ${req.method} ${req.originalUrl} - Status: ${error.statusCode} - Code: ${error.errorCode || 'INTERNAL_ERROR'} - ${err.name || 'Error'}: ${err.message}`);
    if (err.stack) {
      console.error(err.stack);
    }
  } else if (process.env.NODE_ENV === 'production') {
    console.error(`[Error Diagnostics] ${req.method} ${req.originalUrl} - Status: ${error.statusCode} - Code: ${error.errorCode || 'CLIENT_ERROR'} - ${error.message}`);
  }

  const isProduction = process.env.NODE_ENV === 'production';
  const clientMessage =
    isProduction && error.statusCode >= 500 && !error.isOperational
      ? 'Internal Server Error'
      : error.message || 'Internal Server Error';

  res.status(error.statusCode).json({
    success: false,
    status: error.status,
    message: clientMessage,
    ...(error.errorCode && { errorCode: error.errorCode }),
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
};

