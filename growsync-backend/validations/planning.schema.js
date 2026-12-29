const { z } = require('zod');
const economic = require('../services/economicExecution').completionSchema.optional();

// Enums
const ActivityType = z.enum(['fumigacion','siembra','cosecha','fertilizacion','riego','mantenimiento','otro']);
const EditableStatus = z.enum(['planificado','pendiente','en_progreso','completado']);
const StatusFilter = z.enum(['planificado','pendiente','en_progreso','completado','en_demora','cancelado']);
const {FIELD_CONTEXTS,validateFieldContext} = require('../services/planningFieldContext');

// Helpers
const Title = z.string().trim().min(1, 'Título requerido').optional().nullable();
const Description = z.string().trim().optional().nullable();

// Validador de array de UUIDs sin duplicados
const uuidArrayNoDup = (fieldLabel = 'IDs') =>
  z.array(z.string().uuid()).refine(
    (arr) => new Set(arr).size === arr.length,
    { message: `${fieldLabel} duplicados` }
  );

const LotSelectionItem = z.object({
  selection_mode: z.enum(['full_lot','sub_lot','manual_portion']).optional(),
  lot_id: z.string().uuid(),
  sub_lot_id: z.string().uuid().optional().nullable(),
  effective_area_ha: z.union([z.number(), z.string()]).optional().nullable(),
});

const lotSelectionArrayNoDup = z.array(LotSelectionItem).refine(
  (arr) => {
    const keys = arr.map(item => `${item.lot_id}:${item.sub_lot_id || 'full'}`);
    return new Set(keys).size === keys.length;
  },
  { message: 'Lotes o sublotes duplicados' }
);

const requireLotSelection = (val, ctx) => {
  const hasLegacyLots = Array.isArray(val.lot_ids) && val.lot_ids.length > 0;
  const hasSelections = Array.isArray(val.lot_selections) && val.lot_selections.length > 0;

  if (!hasLegacyLots && !hasSelections) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Debes seleccionar al menos un lote o sublote',
      path: ['lot_selections'],
    });
  }
};

const rejectRecipeClientFields = (val,ctx) => {
  if(val.recipe_id && val.products !== undefined) ctx.addIssue({code:z.ZodIssueCode.custom,message:'No envíes productos manuales cuando seleccionás una receta.',path:['products']});
};

// Products item
const ProductItem = z.object({
  dose_amount: z.never().optional(),
  dose_unit: z.never().optional(),
  product_id: z.string().uuid(),
  amount: require('../services/inventoryQuantity').inputQuantitySchema.optional().nullable(),
  unit: require('../services/inventoryUnits').inputUnitSchema.optional().nullable(),
  // Price fields — optional, default pending; stripped by Zod if unknown
  unit_price: z.union([z.number(), z.string()]).transform(v => v === '' || v == null ? null : Number(v)).optional().nullable(),
  price_currency: z.enum(['USD','ARS']).optional().nullable(),
  price_source: z.enum(['reference','batch_cost','manual']).optional().nullable(),
  price_status: z.enum(['confirmed','estimated','pending']).optional().nullable(),
  price_reference_id: z.string().uuid().optional().nullable(),
});

const ActualProductItem = z.object({
  planning_product_id: z.string().uuid(),
  actual_amount: z.union([z.number(), z.string()]),
  unit: require('../services/inventoryUnits').inputUnitSchema.optional(),
});

// Body base (CREATE)
const baseBodyShape = {
  recipe_id: z.string().uuid().nullable().optional(),
  recipe_name_snapshot: z.never().optional(),
  title: Title,
  description: Description,
  activity_type: ActivityType,
  start_at: z.string().datetime({ message: 'start_at debe ser fecha/hora ISO' }),
  end_at: z.string().datetime({ message: 'end_at debe ser fecha/hora ISO' }),
  responsible_user: z.string().uuid(),
  status: EditableStatus,
  vehicle_id: z.string().uuid().optional().nullable(),
  campaign_id: z.string().uuid(),
  field_context: z.enum(FIELD_CONTEXTS, {message:"Seleccioná una situación del lote válida."}).optional().nullable(),
  crop_id: z.string().uuid().optional().nullable(),
  lot_ids: uuidArrayNoDup('Lotes').optional(),
  lot_selections: lotSelectionArrayNoDup.optional(),
  products: z.array(ProductItem).optional(),
  created_by: z.never().optional(),
  assigned_by: z.never().optional(),
  assigned_at: z.never().optional(),
  actor_user_id: z.never().optional(),
};

const refinePlanningBody = (val, ctx) => {
  requireLotSelection(val, ctx);
  rejectRecipeClientFields(val,ctx);

  try { validateFieldContext(val.activity_type,val.crop_id,val.field_context,{creating:true}); }
  catch(error) { ctx.addIssue({code:z.ZodIssueCode.custom,message:error.message,path:[/situación/.test(error.message)?'field_context':'crop_id']}); }

  // start <= end
  const start = Date.parse(val.start_at);
  const end = Date.parse(val.end_at);
  if (Number.isFinite(start) && Number.isFinite(end) && start > end) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'start_at no puede ser mayor que end_at', path: ['end_at'] });
  }

  // products sin duplicados por product_id
  if (val.products && val.products.length) {
    const ids = val.products.map(p => p.product_id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'products contiene product_id duplicados', path: ['products'] });
    }
  }
};

const baseBody = z.object(baseBodyShape).superRefine(refinePlanningBody);

// Schemas exportados
exports.createSchema = z.object({ body: baseBody });

exports.registerCompletedSchema = z.object({
  body: z.object({
    ...baseBodyShape,
    economic,
    status: EditableStatus.optional(),
    actual_products: z.array(z.object({
      product_id:z.string().uuid(),
      actual_amount:z.union([z.string(),z.number()]).transform((value,ctx)=>{
        try{return require('../services/inventoryConversion').decimalText(value);}
        catch(error){ctx.addIssue({code:'custom',message:error.message});return z.NEVER;}
      }),
      unit:require('../services/inventoryUnits').inputUnitSchema,
    }).strict()).optional(),
    effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD'),
  }).superRefine((val,ctx)=>{refinePlanningBody(val,ctx);if(val.recipe_id&&!val.actual_products?.length)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Confirmá las cantidades reales de todos los productos de la receta.',path:['actual_products']});
    if(!val.recipe_id&&val.actual_products!==undefined)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Para carga manual usá productos.',path:['actual_products']});
    if(val.actual_products&&new Set(val.actual_products.map(p=>p.product_id)).size!==val.actual_products.length)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Hay productos repetidos en la confirmación.',path:['actual_products']});}),
});

exports.updateSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object(baseBodyShape).partial().extend({
    // En PATCH, lot_ids/products pueden venir omitidos o vacios; seguimos validando duplicados si vienen
    lot_ids: uuidArrayNoDup('Lotes').optional(),
    lot_selections: lotSelectionArrayNoDup.optional(),
    campaign_id: z.string().uuid().optional().nullable(),
    crop_id: z.string().uuid().optional().nullable(),
    products: z.array(ProductItem).optional(),
    // Opcional: permitir togglear enabled desde PATCH para soft delete/restore
    enabled: z.coerce.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    rejectRecipeClientFields(val,ctx);
    // Si vienen ambas fechas, validar orden
    if (val.start_at && val.end_at) {
      const start = Date.parse(val.start_at);
      const end = Date.parse(val.end_at);
      if (Number.isFinite(start) && Number.isFinite(end) && start > end) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'start_at no puede ser mayor que end_at', path: ['end_at'] });
      }
    }
    // Duplicados en products si vienen
    if (val.products && val.products.length) {
      const ids = val.products.map(p => p.product_id);
      if (new Set(ids).size !== ids.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'products contiene product_id duplicados', path: ['products'] });
      }
    }
  }),
});

exports.idParam = z.object({ params: z.object({ id: z.string().uuid() }) });
exports.startSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({}).strict(),
});
exports.completeActivitySchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ economic, effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD') }).strict(),
});

exports.completeSowingSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD'),
    economic,
    actual_products: z.array(ActualProductItem).optional(),
    created_by: z.never().optional(),
    assigned_by: z.never().optional(),
    assigned_at: z.never().optional(),
    actor_user_id: z.never().optional(),
  }),
});

exports.completeWorkSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD'),
    economic,
    actual_products: z.array(ActualProductItem).optional(),
    created_by: z.never().optional(),
    assigned_by: z.never().optional(),
    assigned_at: z.never().optional(),
    actor_user_id: z.never().optional(),
  }),
});

exports.listQuery = z.object({
  query: z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    type: ActivityType.optional(),
    status: StatusFilter.optional(),
    mine: z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
      .transform(value => value === true || value === 'true' || value === '1').optional(),
    responsible: z.string().uuid().optional(),
    lotId: z.string().uuid().optional(),
    subLotId: z.string().uuid().optional(),
    cropId: z.string().uuid().optional(),
    campaignId: z.string().uuid().optional(),
    search: z.string().optional(),

    // Paginado con coercion a numero
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(1000).optional(),

    // Flags para incluir ocultas/canceladas
    includeCanceled: z.coerce.boolean().optional(),
    includeDisabled: z.coerce.boolean().optional(),
  })
});

exports.recipeOptionsQuery=z.object({query:z.object({
  activity_type:z.enum(['fumigacion','fertilizacion','siembra']),
  field_context:z.enum(FIELD_CONTEXTS).nullable().optional(),crop_id:z.string().uuid().nullable().optional(),
})});