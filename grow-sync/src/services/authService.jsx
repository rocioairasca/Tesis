// src/services/authService.jsx
import { getApiBaseUrl } from "./apiBase";
import { getUserFriendlyError } from "../utils/userFriendlyErrors";

const API_BASE = getApiBaseUrl();

// Helper para headers con Bearer
function authHeaders() {
  const token = localStorage.getItem("access_token");
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

/**
 * LOGIN (POST /api/login)
 * body: { email, password }
 * resp esperada: { access_token, id_token? }
 */
export async function loginUser({ email, password }) {
  const res = await fetch(`${API_BASE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (!res.ok) {
    const err = await safeJson(res);
    throw createFetchError(res, err, "No se pudo iniciar sesión");
  }

  const data = await res.json();

  // Guardamos de una el access_token y el email (para GuardedRoute)
  if (data?.access_token) localStorage.setItem("access_token", data.access_token);
  if (email) localStorage.setItem("auth_email", email);
  if (data?.id_token) localStorage.setItem("id_token", data.id_token);

  return data; // { access_token, id_token? }
}

/**
 * REGISTER (POST /api/register)
 * body: { username, email, password }
 */
export async function registerUser({ username, email, password, token }) {
  const res = await fetch(`${API_BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, email, password, token }),
  });

  const data = await safeJson(res);
  if (!res.ok) {
    throw createFetchError(res, data, "No se pudo registrar el usuario");
  }
  return data; // p.ej. { message: "Usuario creado correctamente" }
}

/**
 * GET USER BY EMAIL (GET /api/users/email/:email)
 * Requiere Authorization: Bearer access_token
 */
export async function getUserDataByEmail(email) {
  if (!email) throw new Error("Email requerido");

  const res = await fetch(`${API_BASE}/users/email/${encodeURIComponent(email)}`, {
    method: "GET",
    headers: authHeaders(),
  });

  if (!res.ok) {
    const err = await safeJson(res);
    throw createFetchError(res, err, "No se pudo obtener el usuario");
  }
  return res.json(); // debería incluir { role, ... }
}

/**
 * INVITE USER (POST /api/users/invite)
 * body: { email, role }
 * Requiere Authorization: Bearer access_token (Admin/Owner)
 */
export async function inviteUser({ email, role }) {
  const res = await fetch(`${API_BASE}/users/invite`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ email, role }),
  });

  const data = await safeJson(res);
  if (!res.ok) {
    throw createFetchError(res, data, "No se pudo crear la invitación");
  }
  return data; // { message, inviteLink?, invitation, email }
}

/**
 * LIST INVITATIONS (GET /api/users/invitations?status=pendiente|usada|vencida)
 * Requiere users.invite o users.view
 */
export async function getInvitations({ status } = {}) {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  const res = await fetch(`${API_BASE}/users/invitations${qs}`, {
    headers: authHeaders(),
  });
  const data = await safeJson(res);
  if (!res.ok) throw createFetchError(res, data, 'No se pudieron cargar las invitaciones');
  return Array.isArray(data) ? data : [];
}

/**
 * CANCEL INVITATION (PATCH /api/users/invitations/:id/cancel)
 * Requiere users.invite
 */
export async function cancelInvitation(id) {
  const res = await fetch(`${API_BASE}/users/invitations/${encodeURIComponent(id)}/cancel`, {
    method: 'PATCH',
    headers: authHeaders(),
  });
  const data = await safeJson(res);
  if (!res.ok) throw createFetchError(res, data, 'No se pudo cancelar la invitación');
  return data;
}

/**
 * GET INVITATION (GET /api/invitations/:token)
 * Obtiene información de la invitación (email)
 */
export async function getInvitation(token) {
  const res = await fetch(`${API_BASE}/invitations/${token}`, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  });

  const data = await safeJson(res);
  if (!res.ok) {
    throw createFetchError(res, data, "Invitación inválida o expirada");
  }
  return data; // { email }
}

async function safeJson(res) {
  try { return await res.json(); } catch { return null; }
}

/**
 * GET CURRENT USER (GET /api/debug/me o /api/auth/me)
 * Requiere Authorization: Bearer access_token
 */
export async function getCurrentUser() {
  const res = await fetch(`${API_BASE}/debug/me`, {
    method: "GET",
    headers: authHeaders(),
  });

  const data = await safeJson(res);

  if (!res.ok) {
    throw createFetchError(res, data, "No se pudo obtener el usuario actual");
  }

  return data.user;
}

export async function updateUserPermissions(userId, custom_permissions) {
  const res = await fetch(`${API_BASE}/users/${userId}/permissions`, {
    method: "PUT",
    headers: authHeaders(),
    body: JSON.stringify({ custom_permissions }),
  });

  const data = await safeJson(res);

  if (!res.ok) {
    throw createFetchError(res, data, "No se pudieron actualizar los permisos");
  }

  return data;
}

function createFetchError(res, data, fallback) {
  const error = new Error(fallback);
  error.status = res.status;
  error.data = data;
  error.userMessage = getUserFriendlyError(error, fallback);
  error.message = error.userMessage;
  return error;
}
