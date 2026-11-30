const crypto = require('crypto');
const supabase = require('../../db/supabaseClient');
const { getEffectivePermissions, PERMISSIONS } = require('../../constants/permissions');
const schema = require('../../validations/users.schema');
const { sendUserInvitationEmail } = require('../../services/emailService');

const ROLE_LABELS = { 0: 'Empleado', 1: 'Supervisor', 2: 'Dueño', 3: 'Administrador' };

module.exports = async function inviteUser(req, res) {
    res.set('Cache-Control', 'no-store');
    const actor = req.user;
    const permissions = getEffectivePermissions(actor);
    if (!permissions.includes('all') && !permissions.includes(PERMISSIONS.USERS_INVITE)) {
        return res.status(403).json({ error: 'Forbidden', message: 'No tienes permisos para invitar usuarios' });
    }
    const parsed = schema.invite.safeParse({ body: req.body });
    if (!parsed.success) {
        return res.status(400).json({ error: 'ValidationError', message: 'Enviá solamente email válido y rol entero entre 0 y 2' });
    }
    const { email, role: inviteRole } = parsed.data.body;
    const { role, company_id } = actor;
    if (!company_id || !Number.isInteger(role) || role < 0 || role > 3 || inviteRole > role) {
        return res.status(403).json({ error: 'Forbidden', message: 'No puedes invitar ese rol en tu empresa' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    try {
        const { data, error } = await supabase
            .from('invitations')
            .insert([{ email, token, company_id, role: inviteRole, expires_at: expiresAt, used: false }])
            .select()
            .single();

        if (error) {
            console.error('Error creating invitation:', { code: error.code });
            return res.status(500).json({ error: 'DbError', message: 'Error al crear la invitación' });
        }

        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
        const inviteLink = `${frontendUrl}/login?token=${token}`;

        // Fetch company name for email template (best-effort, non-blocking)
        let companyName = 'tu empresa';
        try {
            const { data: company } = await supabase
                .from('companies')
                .select('name')
                .eq('id', company_id)
                .maybeSingle();
            if (company?.name) companyName = company.name;
        } catch { /* not critical */ }

        // Attempt email send
        try {
            await sendUserInvitationEmail({
                to: email,
                companyName,
                roleLabel: ROLE_LABELS[inviteRole] ?? 'Usuario',
                inviteLink,
                expiresAt: data.expires_at,
            });
            return res.status(201).json({
                message: 'Invitación creada y enviada por email',
                invitation: data,
                email: { sent: true },
            });
        } catch (emailErr) {
            if (emailErr.code === 'EmailNotConfigured') {
                // Email not configured: return link for manual copy (backward-compatible)
                return res.status(201).json({
                    message: 'Invitación creada correctamente',
                    inviteLink,
                    invitation: data,
                    email: { sent: false },
                });
            }
            // Configured but send failed: preserve invitation, return 202 with link
            console.error('User invitation email failed:', { code: emailErr.code });
            return res.status(202).json({
                message: 'Invitación creada. El email no pudo enviarse; compartí el enlace manualmente.',
                inviteLink,
                invitation: data,
                email: { sent: false },
            });
        }

    } catch (err) {
        console.error('Invite error:', { code: err.code });
        return res.status(500).json({ error: 'ServerError', message: 'Error interno al procesar la invitación' });
    }
};
