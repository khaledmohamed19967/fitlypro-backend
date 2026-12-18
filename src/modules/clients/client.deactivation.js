import PlanAssignment from '../workout-plans/plan-assignment.model.js';
import ClientWorkoutPlanGuard from '../workout-plans/client-workout-plan-guard.model.js';
import NutritionPlanAssignment from '../nutrition-plan-assignments/nutrition-plan-assignment.model.js';
import {
    acquireNutritionClientGuards,
    runInNutritionPlanTransaction,
    syncNutritionClientGuardFromSources,
} from '../nutrition-plan-assignments/nutrition-plan-guard.helpers.js';
import ClientInvitation from '../client-invitations/client-invitation.model.js';
import { CLIENT_INVITATION_STATUS } from '../client-invitations/client-invitation.constants.js';
import User from '../users/user.model.js';
import { cancelPendingSubscriptionJobs } from '../notifications/notification.subscription-schedule.service.js';

/**
 * Client deactivation changes Nutrition, Workout, invitation, and client state in
 * one MongoDB transaction. Historical assignments are retained as cancelled rows.
 */

/**
 * @param {import('mongoose').Types.ObjectId|string} clientId
 * @param {import('mongoose').Types.ObjectId|string} trainerId
 */
export const countActivePlanAssignmentsForClient = async (clientId, trainerId) => {
    const filter = { clientId, trainerId, status: 'active' };
    const [workoutCount, nutritionCount] = await Promise.all([
        PlanAssignment.countDocuments(filter),
        NutritionPlanAssignment.countDocuments(filter),
    ]);
    return workoutCount + nutritionCount;
};

/**
 * @param {import('mongoose').Types.ObjectId|string} clientId
 */
export const persistClientDeactivation = async (clientId, trainerId) => {
    return completeClientDeactivation(clientId, trainerId, true);
};

/**
 * @param {import('mongoose').Types.ObjectId|string} clientId
 * @param {import('mongoose').Types.ObjectId|string} trainerId
 */
export const cancelActivePlanAssignmentsForClient = async (clientId, trainerId) => {
    const filter = { clientId, trainerId, status: 'active' };

    const nutritionResult = await runInNutritionPlanTransaction(async (session) => {
        await acquireNutritionClientGuards([{ trainerId, clientId }], session);
        const result = await NutritionPlanAssignment.updateMany(
            filter,
            { $set: { status: 'cancelled' } },
            { session }
        );
        await syncNutritionClientGuardFromSources({ trainerId, clientId, session });
        return result;
    });
    const workoutResult = await PlanAssignment.updateMany(filter, { $set: { status: 'cancelled' } });

    await ClientWorkoutPlanGuard.updateMany(
        { clientId, trainerId, state: 'active' },
        {
            $set: { state: 'idle', planId: null, assignmentId: null },
            $inc: { version: 1 },
        }
    );

    return {
        workoutCancelled: workoutResult.modifiedCount,
        nutritionCancelled: nutritionResult.modifiedCount,
    };
};

/**
 * @param {import('mongoose').Types.ObjectId|string} clientId
 */
export const revokePendingInvitationsForClient = async (clientId, session = null) => {
    await ClientInvitation.updateMany(
        { clientId, status: CLIENT_INVITATION_STATUS.PENDING },
        {
            $set: {
                status: CLIENT_INVITATION_STATUS.REVOKED,
                revokedAt: new Date(),
            },
        },
        session ? { session } : {}
    );
};

/**
 * @param {import('mongoose').Types.ObjectId|string} clientId
 * @param {import('mongoose').Types.ObjectId|string} trainerId
 * @param {boolean} clientIsActive
 */
export const completeClientDeactivation = async (clientId, trainerId, clientIsActive) => {
    return runInNutritionPlanTransaction(async (session) => {
        const user = await User.findOne({ _id: clientId, role: 'client', trainer: trainerId }).session(session);
        if (!user) throw new Error('Failed to persist client deactivation');

        await acquireNutritionClientGuards([{ trainerId, clientId }], session);
        await NutritionPlanAssignment.updateMany(
            { clientId, trainerId, status: 'active' },
            { $set: { status: 'cancelled' } },
            { session }
        );
        await syncNutritionClientGuardFromSources({ trainerId, clientId, session });

        // Keep existing Workout deactivation behavior, but include its writes in
        // the same transaction so no database state is left partially deactivated.
        await PlanAssignment.updateMany(
            { clientId, trainerId, status: 'active' },
            { $set: { status: 'cancelled' } },
            { session }
        );
        await ClientWorkoutPlanGuard.updateMany(
            { clientId, trainerId, state: 'active' },
            { $set: { state: 'idle', planId: null, assignmentId: null }, $inc: { version: 1 } },
            { session }
        );

        // Invitations are stored in MongoDB too, so revoke them before commit.
        await revokePendingInvitationsForClient(clientId, session);
        if (user.isActive) {
            const result = await User.updateOne(
                { _id: clientId, role: 'client', trainer: trainerId, isActive: true },
                { $set: { isActive: false } },
                { session }
            );
            if (result.modifiedCount === 0) throw new Error('Failed to persist client deactivation');
        }
        await cancelPendingSubscriptionJobs({ clientId }, { session });
        return { applied: Boolean(user.isActive) };
    });
};
