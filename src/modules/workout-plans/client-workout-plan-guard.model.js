import mongoose from 'mongoose';

export const CLIENT_WORKOUT_GUARD_STATES = Object.freeze(['idle', 'draft', 'active']);

/**
 * Per-client coordination lock / state record preventing cross-collection
 * write-skew between active PlanAssignments and client-scoped Draft WorkoutPlans.
 */
const clientWorkoutPlanGuardSchema = new mongoose.Schema(
    {
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Client ID is required'],
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        state: {
            type: String,
            required: true,
            enum: CLIENT_WORKOUT_GUARD_STATES,
            default: 'idle',
        },
        planId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'WorkoutPlan',
            default: null,
        },
        assignmentId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'PlanAssignment',
            default: null,
        },
        version: {
            type: Number,
            required: true,
            min: 0,
            default: 0,
        },
    },
    {
        timestamps: true,
    }
);

clientWorkoutPlanGuardSchema.index(
    { clientId: 1 },
    { unique: true, name: 'clientId_1_unique' }
);

const ClientWorkoutPlanGuard = mongoose.model(
    'ClientWorkoutPlanGuard',
    clientWorkoutPlanGuardSchema
);

export default ClientWorkoutPlanGuard;
