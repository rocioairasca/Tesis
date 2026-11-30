const axios = require('axios');

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildCompanyInvitationEmail({ companyName, inviteLink }) {
  const safeCompanyName = escapeHtml(companyName);
  const safeInviteLink = escapeHtml(inviteLink);

  return {
    subject: 'Invitación a GrowSync',
    html: `
      <div style="font-family: Arial, sans-serif; color: #1f2933; line-height: 1.5; max-width: 560px; margin: 0 auto;">
        <h1 style="font-size: 22px; color: #437118; margin-bottom: 16px;">Invitación a GrowSync</h1>
        <p>Hola,</p>
        <p>Fuiste invitada a crear la cuenta administradora de <strong>${safeCompanyName}</strong> en GrowSync.</p>
        <p>Para completar el registro, abrí el siguiente enlace:</p>
        <p style="margin: 28px 0;">
          <a href="${safeInviteLink}" style="background: #437118; color: #ffffff; padding: 12px 18px; border-radius: 6px; text-decoration: none; display: inline-block;">
            Crear cuenta administradora
          </a>
        </p>
        <p>Si el botón no funciona, copiá y pegá este enlace en tu navegador:</p>
        <p><a href="${safeInviteLink}">${safeInviteLink}</a></p>
        <p style="color: #52606d;">Este enlace vence en 7 días.</p>
      </div>
    `,
    text: [
      'Invitación a GrowSync',
      '',
      `Fuiste invitada a crear la cuenta administradora de ${companyName} en GrowSync.`,
      '',
      `Abrí este enlace para completar el registro: ${inviteLink}`,
      '',
      'Este enlace vence en 7 días.',
    ].join('\n'),
  };
}

async function sendCompanyInvitationEmail({ to, companyName, inviteLink }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;

  if (!apiKey || !from) {
    const error = new Error('Faltan RESEND_API_KEY o EMAIL_FROM');
    error.code = 'EmailNotConfigured';
    throw error;
  }

  const email = buildCompanyInvitationEmail({ companyName, inviteLink });

  const { data } = await axios.post(
    'https://api.resend.com/emails',
    {
      from,
      to: [to],
      subject: email.subject,
      html: email.html,
      text: email.text,
    },
    {
      timeout: 10000,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    }
  );

  return data;
}

function buildUserInvitationEmail({ companyName, roleLabel, inviteLink, expiresAt }) {
  const safeCompanyName = escapeHtml(companyName);
  const safeRoleLabel = escapeHtml(roleLabel);
  const safeInviteLink = escapeHtml(inviteLink);

  let expiryText = 'Este enlace vence en 7 días.';
  if (expiresAt) {
    try {
      const d = new Date(expiresAt);
      expiryText = `Este enlace vence el ${d.toLocaleDateString('es-AR', { day: '2-digit', month: 'long', year: 'numeric' })}.`;
    } catch { /* usar texto por defecto */ }
  }

  return {
    subject: `Invitación a ${safeCompanyName} en GrowSync`,
    html: `
      <div style="font-family: Arial, sans-serif; color: #1f2933; line-height: 1.5; max-width: 560px; margin: 0 auto;">
        <h1 style="font-size: 22px; color: #437118; margin-bottom: 16px;">Invitación a GrowSync</h1>
        <p>Hola,</p>
        <p>Fuiste invitado/a a unirte a <strong>${safeCompanyName}</strong> como <strong>${safeRoleLabel}</strong>.</p>
        <p>Para aceptar la invitación, hacé clic en el siguiente botón:</p>
        <p style="margin: 28px 0;">
          <a href="${safeInviteLink}" style="background: #437118; color: #ffffff; padding: 12px 18px; border-radius: 6px; text-decoration: none; display: inline-block;">
            Aceptar invitación
          </a>
        </p>
        <p>Si el botón no funciona, copiá y pegá este enlace en tu navegador:</p>
        <p><a href="${safeInviteLink}">${safeInviteLink}</a></p>
        <p style="color: #52606d;">${expiryText}</p>
      </div>
    `,
    text: [
      `Invitación a ${companyName} en GrowSync`,
      '',
      `Fuiste invitado/a a unirte a ${companyName} como ${roleLabel}.`,
      '',
      `Aceptá la invitación en: ${inviteLink}`,
      '',
      expiryText,
    ].join('\n'),
  };
}

async function sendUserInvitationEmail({ to, companyName, roleLabel, inviteLink, expiresAt }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;

  if (!apiKey || !from) {
    const error = new Error('Faltan RESEND_API_KEY o EMAIL_FROM');
    error.code = 'EmailNotConfigured';
    throw error;
  }

  const email = buildUserInvitationEmail({ companyName, roleLabel, inviteLink, expiresAt });

  const { data } = await axios.post(
    'https://api.resend.com/emails',
    {
      from,
      to: [to],
      subject: email.subject,
      html: email.html,
      text: email.text,
    },
    {
      timeout: 10000,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    }
  );

  return data;
}

module.exports = {
  sendCompanyInvitationEmail,
  sendUserInvitationEmail,
};
