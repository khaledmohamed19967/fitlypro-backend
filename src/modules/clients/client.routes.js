import express from 'express';
import {
    createClient,
    getMyClients,
    getClientById,
    updateClient,
    updateClientPlan,
    deleteClient,
    reactivateClient,
    addProgressNote,
    getTrainerStats,
    createClientAvatarUploadIntent,
    confirmClientAvatarUpload,
} from './client.controller.js';
import {
    validateCreateClient,
    validateUpdateClient,
    validateUpdateClientPlan,
    validateProgressNote,
} from './client.validator.js';
import {
    validateCreateAvatarUploadIntent,
    validateTrainerAvatarUploadParams,
} from '../avatars/avatar-upload.validator.js';
import { validate, validateParams } from '../../middlewares/validate.js';
import { protect, authorize } from '../../middlewares/auth.middleware.js';
import nutritionProfileRoutes from '../nutrition-profiles/nutrition-profile.routes.js';
import {
    calculatorRouter,
    recommendationRouter,
} from '../nutrition-calculator/nutrition-calculator.routes.js';
import nutritionPlanAssignmentClientRoutes from '../nutrition-plan-assignments/nutrition-plan-assignment.client.routes.js';
import workoutPlanClientRoutes from '../workout-plans/workout-plan.client.routes.js';
import clientSubscriptionClientRoutes from '../client-subscriptions/client-subscription.client.routes.js';
import clientAssessmentRoutes from '../client-assessments/client-assessment.routes.js';
import trainingAssessmentRoutes from '../training-assessments/training-assessment.routes.js';
import { createClientInvitation } from '../client-invitations/client-invitation.controller.js';
import { validateCreateClientInvitation } from '../client-invitations/client-invitation.validator.js';

const router = express.Router();

/**
 * Client Routes
 * All routes require authentication and trainer role
 */

// Apply authentication middleware to all routes
router.use(protect);
router.use(authorize('trainer', 'admin'));

// Statistics route (before :id to avoid conflict)
router.get('/stats', getTrainerStats);

// Avatar upload intent & confirmation (before :id to avoid conflict)
router.post(
    '/avatar-upload-intents',
    authorize('trainer'),
    validate(validateCreateAvatarUploadIntent),
    createClientAvatarUploadIntent
);
router.post(
    '/avatar-upload-intents/:uploadId/confirm',
    authorize('trainer'),
    validateParams(validateTrainerAvatarUploadParams),
    confirmClientAvatarUpload
);

// CRUD routes
router
    .route('/')
    .get(getMyClients)
    .post(validate(validateCreateClient), createClient);

// Nested nutrition / workout modules (before /:id CRUD so static segments match first is fine —
// these use /:id/... so mount explicitly)
router.use('/:id/nutrition-profile', nutritionProfileRoutes);
router.use('/:id/nutrition-calculator', calculatorRouter);
router.use('/:id/nutrition-recommendations', recommendationRouter);
router.use('/:id/nutrition-plan-assignment', nutritionPlanAssignmentClientRoutes);
router.use('/:id/workout-plan-assignment', workoutPlanClientRoutes);
router.use('/:id/subscription', clientSubscriptionClientRoutes);
router.use('/:id/assessments', clientAssessmentRoutes);
router.use('/:id/training-assessments', trainingAssessmentRoutes);

router.post(
    '/:id/invitation',
    validate(validateCreateClientInvitation),
    createClientInvitation
);

router.post('/:id/reactivate', reactivateClient);

router.put(
    '/:id/plan',
    validate(validateUpdateClientPlan),
    updateClientPlan
);

router
    .route('/:id')
    .get(getClientById)
    .put(validate(validateUpdateClient), updateClient)
    .delete(deleteClient);

// Progress notes route
router
    .route('/:id/progress')
    .post(validate(validateProgressNote), addProgressNote);

export default router;
