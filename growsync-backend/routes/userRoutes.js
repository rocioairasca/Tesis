/**
 * Ruta: Usuarios
 * Ubicación: routes/userRoutes.js
 * Descripción:
 *  Define los endpoints para la gestión de usuarios.
 *  Incluye listado, actualización de roles y búsqueda por email.
 * 
 * Mejoras de Código (Refactorización):
 *  - Implementación de manejo de errores centralizado con `next(err)`.
 *  - Documentación clara de roles y permisos.
 */
const router = require('express').Router();

const checkJwt = require('../middleware/checkJwt');
const userData = require('../middleware/userData');
const checkRole = require('../middleware/checkRole');
const validate = require('../middleware/validate');
const schema = require('../validations/users.schema');

const supabase = require('../db/supabaseClient');
const updateRole = require('../controllers/users/updateRole');
const profile = require('../controllers/users/profile')(supabase);
const {validateProfile} = require('../validations/userProfile.schema');
// Self-service: authenticated identity only, no administrative permission required.
router.get('/me', checkJwt, userData, validateProfile, profile);
router.patch('/me/profile', checkJwt, userData, validateProfile, profile);


const requirePermission = require('../middleware/requirePermission');
const requireAnyPermission = require('../middleware/requireAnyPermission');
const { PERMISSIONS } = require('../constants/permissions');
const updatePermissions = require('../controllers/users/updatePermissions');

/**
 * Roles:
 *  0 = Empleado (logueado)
 *  1 = Supervisor
 *  2 = Dueño
 *  3 = Admin
 *
 * Notas:
 * - Protegemos TODAS las rutas con token (checkJwt) + carga de usuario (userData).
 * - Listado completo y cambio de rol: Admin (3).
 * - Buscar por email:
 *    - Admin (3) puede ver cualquiera.
 *    - Usuarios con rol < 3 solo pueden ver SU PROPIO email.
 */

// ----------------------------------------------------------------------------
// RESPONSABLES para planificaciones — usuarios habilitados de la misma empresa
// GET /api/users/planning-responsibles
// ----------------------------------------------------------------------------
router.get('/planning-responsibles',
  checkJwt,
  userData,
  requireAnyPermission(PERMISSIONS.PLANNING_CREATE, PERMISSIONS.PLANNING_EDIT),
  async (req, res, next) => {
    try {
      const { company_id } = req.user;
      if (!company_id) {
        return res.status(400).json({ message: 'No pudimos identificar tu empresa. Cerrá sesión e ingresá nuevamente.' });
      }

      const { data, error } = await supabase
        .from('users')
        .select('id,full_name,email,role')
        .eq('company_id', company_id)
        .eq('enabled', true)
        .order('full_name', { ascending: true });

      if (error) throw error;

      return res.json(data || []);
    } catch (err) {
      next(err);
    }
  }
);

// ----------------------------------------------------------------------------
// LISTAR usuarios (paginado) — Admin
// GET /api/users?Page=&pageSize=&includeDisabled=0/1&q=
// ----------------------------------------------------------------------------
router.get('/',
  checkJwt, userData, checkRole(3),
  validate(schema.listQuery),
  async (req, res, next) => {
    try {
      const {
        page = 1,
        pageSize = 50,
        includeDisabled = false,
        q,
      } = req.query;

      const limit = Math.min(Math.max(Number(pageSize) || 50, 1), 1000);
      const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;
      const rangeFrom = offset;
      const rangeTo = offset + limit - 1;

      // Selección explicita (evita exponer columnas sensibles si existiesen)
      const columns = 'id,email,full_name,role,enabled,created_at,auth0_id,custom_permissions,company_id';

      let query = supabase
        .from('users')
        .select(columns, { count: 'exact' })
        .eq('company_id', req.user.company_id)
        .order('created_at', { ascending: false });

      if (!includeDisabled) query = query.eq('enabled', true);
      if (q && q.trim().length >= 2) {
        // Busqueda por email (ilike para no diferenciar mayusculas/minusculas)
        query = query.ilike('email', `%${q}%`);
      }

      // Rango de paginado
      query = query.range(rangeFrom, rangeTo);

      const { data, error, count } = await query;

      if (error) throw error;

      return res.json({
        data,
        page: Number(page),
        pageSize: limit,
        total: count ?? data?.length ?? 0,
      });
    } catch (err) {
      next(err);
    }
  }
);

// ----------------------------------------------------------------------------
/** Actualizar rol — Admin
 * PUT /api/users/:id/role  { role: 0|1|2|3 }
 */
router.put('/:id/role',
  checkJwt, userData, checkRole(3),
  validate(schema.updateRole),
  updateRole
);

router.put(
  "/:id/permissions",
  checkJwt,
  userData,
  checkRole(3),
  requirePermission(PERMISSIONS.USERS_PERMISSIONS),
  updatePermissions
);

// ----------------------------------------------------------------------------
/** Obtener usuario por email
 * GET /api/users/email/:email
 * - Admin puede ver cualquiera.
 * - Usuarios con rol < 3 solo pueden ver su propio email.
 */
router.get('/email/:email',
  checkJwt, userData,
  validate(schema.emailParam),
  async (req, res, next) => {
    const { email } = req.params;

    try {
      // Self-access si no es admin
      if (req.user.role < 3 && req.user.email !== email) {
        return res.status(403).json({ message: 'Acceso denegado' });
      }

      const { data, error } = await supabase
        .from('users')
        .select(`
          id,
          email,
          full_name,
          role,
          enabled,
          created_at,
          auth0_id,
          company_id,
          custom_permissions,
          companies (
            id,
            name
          )
        `)
        .eq('email', email)
        .eq('company_id', req.user.company_id)
        .maybeSingle();

      if (error) {
        // PGRST116 = no encontrado (shape puede variar según SDK)
        if (error.code === 'PGRST116') {
          return res.status(404).json({ message: 'Usuario no encontrado' });
        }
        throw error;
      }

      if (!data) {
        return res.status(404).json({ message: 'Usuario no encontrado' });
      }

      const formattedUser = {
        ...data,
        company_name: data.companies?.name || null,
      };

      return res.json(formattedUser);
      
    } catch (err) {
      next(err);
    }
  }
);

// ----------------------------------------------------------------------------
/** Invitar usuario — permiso efectivo users.invite y límite de rol
 * POST /api/users/invite
 * Body: { email, role }
 */
const inviteUser = require('../controllers/auth/inviteUser');
router.post('/invite',
  checkJwt, userData,
  requirePermission(PERMISSIONS.USERS_INVITE),
  validate(schema.invite),
  inviteUser
);

// ----------------------------------------------------------------------------
/** Listar invitaciones de la empresa
 * GET /api/users/invitations?status=pendiente|usada|vencida
 * Requiere users.invite o users.view
 */
const listInvitations = require('../controllers/users/listInvitations');
router.get('/invitations',
  checkJwt, userData,
  requireAnyPermission(PERMISSIONS.USERS_INVITE, PERMISSIONS.USERS_VIEW),
  listInvitations
);

// ----------------------------------------------------------------------------
/** Cancelar invitación pendiente
 * PATCH /api/users/invitations/:id/cancel
 * Requiere users.invite
 */
const cancelInvitation = require('../controllers/users/cancelInvitation');
router.patch('/invitations/:id/cancel',
  checkJwt, userData,
  requirePermission(PERMISSIONS.USERS_INVITE),
  cancelInvitation
);

module.exports = router;

