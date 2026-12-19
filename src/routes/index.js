import express from 'express';
import userRoutes from '../modules/users/user.routes.js';
import authRoutes from '../modules/auth/auth.routes.js';
import clientRoutes from '../modules/clients/client.routes.js';
import exerciseRoutes from '../modules/exercises/exercise.routes.js';
import publicExerciseRoutes from '../modules/exercises/exercise.public.routes.js';
import workoutPlanRoutes from '../modules/workout-plans/workout-plan.routes.js';
import workoutPlanPlayerRoutes from '../modules/workout-plans/workout-plan.player.routes.js';
import nutritionPlanPlayerRoutes from '../modules/nutrition-plan-assignments/nutrition-plan.player.routes.js';
import foodRoutes from '../modules/foods/food.routes.js';
import nutritionPlanRoutes from '../modules/nutrition-plans/nutrition-plan.routes.js';
import planExportRoutes from '../modules/plan-exports/plan-export.routes.js';
import clientInvitationRoutes from '../modules/client-invitations/client-invitation.routes.js';
import clientProspectInvitationRoutes from '../modules/client-prospect-invitations/client-prospect-invitation.routes.js';
import clientRegistrationRequestRoutes from '../modules/client-registration-requests/client-registration-request.routes.js';
import healthReferenceRoutes from '../modules/health-reference/health-reference.routes.js';
import coachDashboardRoutes from '../modules/coach-dashboard/coach-dashboard.routes.js';
import contactRoutes from '../modules/contact/contact.routes.js';
import superAdminRoutes from '../modules/super-admin/super-admin.routes.js';
import clientFolderRoutes from '../modules/client-files/client-folder.routes.js';
import notificationRoutes, {
    notificationJobRoutes,
} from '../modules/notifications/notification.routes.js';

const router = express.Router();

/**
 * Main Routes Configuration
 */

// Health check endpoint
router.get('/health', (req, res) => {
    res.status(200).json({
        success: true,
        message: 'API is running',
        timestamp: new Date().toISOString(),
    });
});

// Module routes
router.use('/users', userRoutes);
router.use('/auth', authRoutes);
router.use('/clients', clientRoutes);
router.use('/client-files', clientFolderRoutes);
router.use('/coach-dashboard', coachDashboardRoutes);
router.use('/super-admin', superAdminRoutes);
router.use('/health-reference-options', healthReferenceRoutes);
router.use('/client-invitations', clientInvitationRoutes);
router.use('/client-prospect-invitations', clientProspectInvitationRoutes);
router.use('/client-registration-requests', clientRegistrationRequestRoutes);
router.use('/exercises', exerciseRoutes);
router.use('/public/exercises', publicExerciseRoutes);
router.use('/workout-plans', workoutPlanRoutes);
router.use('/me', workoutPlanPlayerRoutes);
router.use('/me', nutritionPlanPlayerRoutes);
router.use('/foods', foodRoutes);
router.use('/nutrition-plans', nutritionPlanRoutes);
router.use('/plan-exports', planExportRoutes);
router.use('/contact', contactRoutes);
router.use('/notifications', notificationRoutes);
router.use('/internal/notifications', notificationJobRoutes);

// Add more module routes here

export default router;
