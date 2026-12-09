/*
 * Copyright (c) "Neo4j"
 * Neo4j Sweden AB [http://neo4j.com]
 */

import type { Clause, Expr, Variable } from "@neo4j/cypher-builder";
import Cypher from "@neo4j/cypher-builder";
import { wrapSubqueriesInCypherCalls } from "../../../utils/wrap-subquery-in-calls";
import { QueryASTContext } from "../../QueryASTContext";
import type { QueryASTNode } from "../../QueryASTNode";
import { Field } from "../Field";
import type { Pagination } from "../../pagination/Pagination";
import type { Sort, SortField } from "../../sort/Sort";

export class GroupByField extends Field {
    private by: string[];

    private nodeFields: Field[] = [];
    private valuesFields: Field[] = [];
    private edgeFields: Field[] = []; // TODO: merge with attachedTo?
    private aggregationField: Field | undefined;

    protected pagination: Pagination | undefined;
    protected sortFields: Array<{ node: Sort[]; edge: Sort[] }> = [];

    private resultVariable = new Cypher.Variable();

    constructor({ alias, by }: { alias: string; by: string[] }) {
        super(alias);
        this.by = by;
    }

    public print(): string {
        return `${super.print()} [${this.by.join(",")}]`;
    }

    public getProjectionField(_variable: Variable): string | Record<string, Expr> {
        return {
            [this.alias]: this.resultVariable,
        };
    }

    public setNodeFields(fields: Field[]) {
        this.nodeFields = fields;
    }
    public setValuesFields(fields: Field[]) {
        this.valuesFields = fields;
    }

    public setEdgeFields(fields: Field[]) {
        this.edgeFields = fields;
    }
    public setAggregationField(fields: Field) {
        this.aggregationField = fields;
    }

    public addPagination(pagination: Pagination): void {
        this.pagination = pagination;
    }

    public addSort(sortElement: { node: Sort[]; edge: Sort[] }): void {
        this.sortFields.push(sortElement);
    }

    public getChildren(): QueryASTNode[] {
        return [
            ...this.nodeFields,
            ...this.edgeFields,
            ...(this.aggregationField ? [this.aggregationField] : []),
            ...this.valuesFields,
            ...(this.pagination ? [this.pagination] : []),
        ];
    }

    public getSubqueries(context: QueryASTContext): Clause[] {
        if (!context.target) {
            throw new Error("Invalid target");
        }

        // const valuesProjectionMap = this.createProjectionMapForValues(context as QueryASTContext<Cypher.Node>);

        const subqueriesForGroupByField = wrapSubqueriesInCypherCalls(
            context,
            this.nodeFields.filter((f) => this.by.includes(f.alias)),
            [context.target]
        );

        const nodeAndEdgeSubqueriesExceptGroupByField = wrapSubqueriesInCypherCalls(
            context,
            [...this.nodeFields.filter((f) => !this.by.includes(f.alias)), ...this.edgeFields],
            [context.target]
        );

        const edgeProjectionMap = this.createProjectionMapForEdge(context as QueryASTContext<Cypher.Node>);
        const groupByFields: Array<[Cypher.Expr, string]> = this.by.map((prop) => {
            if (!context.target) {
                throw new Error("target not available");
            }
            const isComputed = this.nodeFields.find((f) => f.alias === prop)?.getProjectionField(context.target);
            if (isComputed && typeof isComputed !== "string" && isComputed[prop]) {
                return [isComputed[prop], prop];
            }

            return [context.target.property(prop), prop];
        });

        // =====================
        const { paginationWith, sortWith } = this.generateSortAndPaginationClause(
            context as QueryASTContext<Cypher.Node>
        );

        // TODO: refactor make this an object
        const groupedByFieldsVars = this.by.map((prop) => new Cypher.NamedVariable(prop));

        const groupedNodes = Cypher.collect(
            this.createProjectionMapForEdgeWithNode(context as QueryASTContext<Cypher.Node>)
        );
        const groupedNodesVar = new Cypher.NamedVariable("groupedNodes");
        const groupingWithStatement = new Cypher.With(...groupByFields, [groupedNodes, groupedNodesVar]);

        const groupedEdgesVar = new Cypher.NamedVariable("groupedEdges");
        const groupedEdgeVar = new Cypher.Variable();
        const collectEdgesSubquery = new Cypher.Collect(
            Cypher.utils.concat(
                new Cypher.Unwind([groupedNodesVar, groupedEdgeVar]).with([
                    groupedEdgeVar.property("node"),
                    context.target,
                ]),
                sortWith, // TODO: figure out if this is the correct place...
                ...nodeAndEdgeSubqueriesExceptGroupByField,
                paginationWith,
                new Cypher.Return(edgeProjectionMap)
            )
        );
        const aggregateResultVar = new Cypher.NamedVariable("aggregate");

        const valuesProjection = new Cypher.Map();
        this.by.forEach((fieldName, i) => {
            valuesProjection.set(fieldName, groupedByFieldsVars[i]!);
        });

        const groupByMapResult = new Cypher.Map({
            edges: groupedEdgesVar,
            values: valuesProjection,
        });

        // ================
        // const groupedMapResult = new Cypher.Map({
        //     edges: Cypher.collect(edgeProjectionMap),
        //     values: valuesProjectionMap,
        // });

        // const subqueries: Cypher.Clause[] = [];
        const subqueries: Cypher.Clause[] = subqueriesForGroupByField;
        if (this.aggregationField) {
            const aggregationContext = new QueryASTContext({ ...context, varTarget: groupedNodesVar });
            const aggregationSubqueries = wrapSubqueriesInCypherCalls(
                aggregationContext,
                [this.aggregationField],
                [groupedNodesVar]
            );
            // groupedMapResult.set(
            //     "aggregate",
            //     Cypher.collect(this.createProjectionMapForEdgeWithNode(context as QueryASTContext<Cypher.Node>))
            // );
            groupByMapResult.set("aggregate", aggregateResultVar);

            const aggregationProjection = this.aggregationField.getProjectionField(this.resultVariable) as Record<
                string,
                Cypher.Expr
            >;

            // ===================

            const groupedEdgesWithStatement = new Cypher.With(
                ...groupedByFieldsVars,
                groupedNodesVar,
                [aggregationProjection[this.aggregationField.alias]!, aggregateResultVar],
                [collectEdgesSubquery, groupedEdgesVar]
            );
            // ===================
            const { paginationWith, sortWith } = this.generateSortAndPaginationClause(
                context as QueryASTContext<Cypher.Node>
            );
            if (sortWith) {
                subqueries.push(sortWith);
            }
            subqueries.push(groupingWithStatement, ...aggregationSubqueries);
            if (paginationWith) {
                subqueries.push(paginationWith);
            }
            subqueries.push(groupedEdgesWithStatement, new Cypher.Return([groupByMapResult, this.resultVariable]));
        } else {
            const groupedEdgesWithStatement = new Cypher.With(...groupedByFieldsVars, groupedNodesVar, [
                collectEdgesSubquery,
                groupedEdgesVar,
            ]);
            const { paginationWith, sortWith } = this.generateSortAndPaginationClause(
                context as QueryASTContext<Cypher.Node>
            );
            if (sortWith) {
                subqueries.push(sortWith);
            }
            subqueries.push(groupingWithStatement);
            if (paginationWith) {
                subqueries.push(paginationWith);
            }
            subqueries.push(groupedEdgesWithStatement, new Cypher.Return([groupByMapResult, this.resultVariable]));
        }

        const edgeVar = new Cypher.NamedVariable("edge");
        const edgesVar = new Cypher.NamedVariable("edges");
        const unwindClause = this.getUnwindClause(context as QueryASTContext<Cypher.Node>, edgeVar, edgesVar);

        return [
            new Cypher.With("*", [
                new Cypher.Collect(
                    new Cypher.Call(Cypher.utils.concat(unwindClause, Cypher.utils.concat(...subqueries)), [
                        edgesVar,
                    ]).return(this.resultVariable)
                ),
                this.resultVariable,
            ]),
        ];
    }

    private createProjectionMapForEdgeWithNode(context: QueryASTContext<Cypher.Node>): Cypher.Map {
        return new Cypher.Map({
            node: context.target,
        });
    }

    private createProjectionMapForEdge(context: QueryASTContext<Cypher.Node>): Cypher.Map {
        const edgeProjectionMap = new Cypher.Map();
        // this.addProjectionMapForRelationshipProperties(context, edgeProjectionMap);

        edgeProjectionMap.set("node", this.createProjectionMapForNode(context));
        // edgeProjectionMap.set("properties", this.createProjectionMapForNode(context));
        return edgeProjectionMap;
    }

    // private createProjectionMapForValues(context: QueryASTContext<Cypher.Node>): Cypher.Map {
    //     const projectionMap = this.generateProjectionMapForFields(this.valuesFields, context.target);
    //     if (projectionMap.size === 0) {
    //         projectionMap.set({});
    //     }
    //     return projectionMap;
    // }

    private createProjectionMapForNode(context: QueryASTContext<Cypher.Node>): Cypher.Map {
        const projectionMap = this.generateProjectionMapForFields(this.nodeFields, context.target);
        if (projectionMap.size === 0) {
            projectionMap.set({
                __id: Cypher.elementId(context.target),
            });
        }
        return projectionMap;
    }

    /** Given a set of fields, generate a projection map.
     * @param projectionMap - If provided, the new projection fields will be added to that map, instead of creating a new one
     */
    private generateProjectionMapForFields(
        fields: Field[],
        target: Cypher.Variable,
        projectionMap?: Cypher.Map
    ): Cypher.Map {
        if (!projectionMap) {
            projectionMap = new Cypher.Map();
        }

        fields.forEach((f) => {
            const p = f.getProjectionField(target);
            if (typeof p === "string") {
                projectionMap.set(p, target.property(p));
            } else {
                //    TODO: refactor
                const isGroupingKey = this.by.includes(f.alias);
                const fieldName = f.alias;
                if (isGroupingKey && fieldName && p[fieldName]) {
                    projectionMap.set({ [fieldName]: new Cypher.NamedVariable(fieldName) });
                } else {
                    projectionMap.set(p);
                }
            }
        });

        return projectionMap;
    }

    private getUnwindClause(
        context: QueryASTContext<Cypher.Node>,
        edgeVar: Cypher.Variable,
        edgesVar: Cypher.Variable
    ): Cypher.With {
        const unwindClause = new Cypher.Unwind([edgesVar, edgeVar]).with([edgeVar.property("node"), context.target]);
        if (context.relationship) {
            unwindClause.addColumns([edgeVar.property("relationship"), context.relationship]);
        }

        return unwindClause;
    }

    // TODO: figure out a way to drop all these "WITH *"s
    private generateSortAndPaginationClause(context: QueryASTContext<Cypher.Node>): {
        paginationWith: Cypher.With | undefined;
        sortWith: Cypher.With | undefined;
    } {
        const shouldGenerateSortWith = this.pagination || this.sortFields.length > 0;
        if (!shouldGenerateSortWith) {
            return { paginationWith: undefined, sortWith: undefined };
        }
        const paginationWith = new Cypher.With("*");
        this.addPaginationSubclauses(paginationWith);
        const sortWith = new Cypher.With("*");
        this.addSortSubclause(sortWith, context);

        return { paginationWith, sortWith };
    }

    private addPaginationSubclauses(clause: Cypher.With): void {
        const paginationField = this.pagination && this.pagination.getPagination();
        if (paginationField?.limit) {
            clause.limit(paginationField.limit);
        }
        if (paginationField?.skip) {
            clause.skip(paginationField.skip);
        }
    }

    private addSortSubclause(clause: Cypher.With, context: QueryASTContext<Cypher.Node>): void {
        if (this.sortFields.length > 0) {
            const sortFields = this.getSortFields({
                context: context,
                nodeVar: context.target,
                edgeVar: context.relationship,
            });
            clause.orderBy(...sortFields);
        }
    }

    private getSortFields({
        context,
        nodeVar,
        edgeVar,
    }: {
        context: QueryASTContext;
        nodeVar: Cypher.Variable | Cypher.Property;
        edgeVar?: Cypher.Variable | Cypher.Property;
    }): SortField[] {
        const aliasSort = true;
        return this.sortFields.flatMap(({ node, edge }) => {
            const nodeFields = node.flatMap((s) => s.getSortFields(context, nodeVar, aliasSort));
            if (edgeVar) {
                const edgeFields = edge.flatMap((s) => s.getSortFields(context, edgeVar, aliasSort));
                return [...nodeFields, ...edgeFields];
            }
            return nodeFields;
        });
    }
}
